import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { obj, str, num, bool } from '@earendil-works/pi-schema';
import { Harness, createRegistry, defineExtension, defineSignal, defineTool, hook,
  GenerationTask, ToolTask } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { openLedger } from './ledger.mjs';

const args = { target: 'box', text: 'hello' };
const schema = obj({ target: str(), text: str() });
const Decision = defineSignal({ name: 'lab.decision', version: 1,
  schema: obj({ task: num(), name: str(), actor: str(), args: schema, allow: bool(), until: num() }) });

function brief({ id, kind, state }) {
  return { id, kind, status: state.status, phase: state.checkpoint?.phase,
    attempt: state.checkpoint?.attempt, replay: state.checkpoint?.replay, outcome: state.outcome?.status };
}

export async function probe({ dir, scenario, step, session = 'A', previous }) {
  const ledger = openLedger(dir);
  const reports = [];
  const events = [];
  const useTool = ['park', 'signal', 'recover'].includes(step) && !['request','before','response'].includes(scenario);
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  let h, root, submission;
  const snapshot = async () => (await h.inspect(ctx)).tasks.map(t => brief(t.record));
  const history = async () => {
    const { items, next } = await root.entries({ order: 'ascending' }, 100, undefined, ctx);
    if (next) throw Error('unexpected pagination');
    return items.filter(e => e.kind !== 'pi.system').map(e => ({
      kind: e.kind, id: e.id, task: e.byTaskId, text: e.model?.[0]?.content?.[0]?.text,
      error: e.model?.[0]?.isError, codes: e.data?.diagnostics?.map(d => d.code),
    }));
  };
  const observe = async () => ({
    session, submission: submission?.id, status: submission && (await submission.status(ctx)).status,
    tasks: await snapshot(), history: await history(), ...ledger.stats(), events: [...events], reports: [...reports],
  });
  async function barrier(point) {
    if (scenario !== point || step === 'recover') return;
    process.send({ barrier: point, ...await observe() });
    await new Promise(() => {}); // The parent kills only this fork after receiving the committed view.
  }

  const respond = async ({ messages }) => {
    ledger.count('model');
    await barrier('request');
    if (messages.some(m => m.role === 'toolResult')) {
      await barrier('known');
    } else if (useTool) {
      return fauxAssistantMessage(fauxToolCall('record', args, { id: 'call-1' }), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('answer-' + session);
  };
  faux.setResponses(Array(6).fill(respond));

  const tool = defineTool({
    name: 'record', description: 'Append a synthetic record', parameters: schema,
    replay: ['intent','prewrite','expire-on-resume'].includes(scenario) ? 'safe' : 'unsafe',
    async execute(actual, api) {
      ledger.count('execute');
      await barrier('prewrite');
      await barrier('expire-on-resume');
      const result = ledger.claim(api.taskId, actual, scenario === 'expire-on-resume' ? 101 : 100);
      events.push(result);
      if (result !== 'claimed') return { isError: true, output: [{ type: 'text', text: result }] };
      const receipt = ledger.write(api.taskId);
      if (['lost','unavailable'].includes(scenario)) await barrier(scenario);
      if (ledger.acknowledge(api.taskId, receipt) !== 1) throw Error('unmatched receipt');
      await barrier('receipt');
      return { output: [{ type: 'text', text: receipt }] };
    },
  });
  const hooks = [
    hook(GenerationTask, {
      beforeRequest: async () => { await barrier('before'); },
      afterResponse: async () => { await barrier('response'); },
    }),
    hook(ToolTask, {
      async beforeTool(call, api, context) {
        ledger.count('gate');
        const state = await api.readSignal(Decision, 'one', context);
        if (!state) return { sleep: { signals: [Decision.key('one')] } };
        if (state.kind !== 'value') return { block: 'expired' };
        const verdict = ledger.decide(state.value, api.taskId, call.name, call.arguments, 100);
        events.push(verdict);
        if (verdict !== 'approved') return { block: verdict };
        await barrier('intent');
      },
      afterTool(call, result) {
        events.push(...result.diagnostics.map(d => d.code));
        return result;
      },
    }),
  ];
  if (scenario === 'rewrite') hooks.push(hook(ToolTask, {
    beforeTool: () => ({ arguments: { ...args, text: 'changed' } }),
  }));
  registry.install(defineExtension({ name: 'lab', tools: [tool], hooks }));
  const open = async () => Harness.open(await openNodeSqliteStorage(join(dir, session + '.sqlite')), {
    models, registry, settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 } },
    onReport: report => reports.push(report.kind),
  }, ctx);
  const submit = (r, requestId = 'req-1', content = 'input-' + session) =>
    r.submit({ type: 'input', requestId, content }, ctx);

  async function execute() {
    if (step === 'recover') ledger.quarantine();
    h = await open();
    root = await h.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
    const extra = {};
    if (previous) {
      submission = await h.submission(previous.submission, ctx);
      extra.reopen = await observe();
      if (step === 'read') {
        extra.old = brief(await h.getTask(previous.history.at(-1).task, ctx));
        extra.retry = (await submit(root)).id;
      }
      if (step === 'signal') {
        const task = previous.tasks.find(t => t.kind === 'pi.tool').id;
        const value = { task, actor: scenario === 'actor' ? 'dot-B' : 'dot-A', name: 'record',
          args: scenario === 'args' ? { ...args, text: 'other' } : args,
          allow: scenario !== 'denied', until: scenario === 'expired' ? 100 : 101 };
        const send = () => h.signal(task, Decision, 'one', value, ctx);
        extra.signal = await send();
        if (scenario === 'duplicate') {
          extra.again = await send();
          await submission.wait(ctx);
          extra.late = await send();
        }
      }
      if (step === 'recover') h.resume();
    } else if (step === 'dedup') {
      const concurrent = await Promise.all([submit(root), submit(root)]);
      submission = concurrent[0];
      await submission.wait(ctx);
      const serial = await submit(root);
      extra.ids = [...concurrent, serial].map(s => s.id);
      try { extra.conflict = (await submit(root, 'req-1', 'changed')).id; }
      catch (error) { extra.conflict = error.name; }
      const other = await submit(root, 'req-2', 'second');
      extra.other = other.id;
      extra.otherStatus = (await other.wait(ctx)).status;
    } else if (step === 'writers') {
      // Both connections see the same initialized session before either admission.
      const challenger = await open();
      // Only the competing submissions may fail here. Opening and closing must succeed.
      const attempt = async (r, key) => {
        try { return (await (await submit(r, key, key)).wait(ctx)).status; }
        catch (error) {
          const message = (error.cause ?? error).message;
          if (!/^(database is locked|ID \d+ already belongs to entry)$/.test(message)) throw error;
          return message;
        }
      };
      try {
        const rival = await challenger.root(ctx);
        extra.race = await Promise.all([attempt(root, 'owner'), attempt(rival, 'rival')]);
        // Either handle may have failed. Read durable admissions on a third connection.
      } finally { await challenger.close(ctx); }
      await h.close(ctx);
      h = undefined;
      // A fresh connection takes over while a former owner still has its handle.
      h = await open();
      root = await h.root(ctx);
      extra.afterRace = await history();
      if (extra.race.every(status => status !== 'done')) {
        const [pending] = (await h.inspect(ctx)).submissions;
        if (!pending || !['owner','rival'].includes(pending.requestId)) throw Error('no admitted request to reconcile');
        const retry = await submit(root, pending.requestId, pending.requestId);
        extra.recheck = { key: pending.requestId, original: pending.id, retry: retry.id,
          status: (await retry.wait(ctx)).status, users: (await history()).filter(e => e.kind === 'pi.user').length };
      }
      const peer = await open();
      try {
        await peer.root(ctx);
        // Model a host lease handoff without adding a fence to the SDK.
        ledger.control.exec("CREATE TABLE lease(epoch INTEGER); INSERT INTO lease VALUES (1)");
        const epoch = () => ledger.control.prepare('SELECT epoch FROM lease').get().epoch;
        const former = epoch();
        ledger.control.exec('UPDATE lease SET epoch=epoch+1');
        extra.epochs = [former, epoch()];
        extra.formerWhilePeerOpen = await attempt(root, 'former');
      } finally { await peer.close(ctx); }
      const successor = await open();
      try { extra.takeover = await attempt(await successor.root(ctx), 'new-owner'); }
      finally { await successor.close(ctx); }
      extra.stale = await attempt(root, 'old-owner');
      await h.close(ctx);
      h = undefined;
      h = await open();
      root = await h.root(ctx);
      return { ...extra, ...await observe() };
    } else {
      submission = await submit(root);
    }
    if (step === 'park') {
      while (!(await snapshot()).some(t => t.kind === 'pi.tool' && t.status === 'sleeping')) await delay(10);
    } else {
      await submission.wait(ctx);
    }
    if (previous) {
      extra.restored = await Promise.all(previous.tasks.map(async t => brief(await h.getTask(t.id, ctx))));
      if (step === 'recover' && ['lost','unavailable'].includes(scenario)) {
        extra.beforeQuery = ledger.stats();
        extra.reconciled = ledger.reconcile(previous.intents[0].task, scenario === 'lost');
      }
    }
    return { ...extra, ...await observe() };
  }

  let result;
  const errors = [];
  try { result = await execute(); }
  catch (error) { errors.push(error); }
  try { await h?.close(ctx); }
  catch (error) { errors.push(error); }
  try { ledger.close(); }
  catch (error) { errors.push(error); }
  if (errors.length) {
    const error = errors.length === 1 ? errors[0] :
      new AggregateError(errors, errors.map(e => e.message).join(' / '));
    throw Object.assign(error, { reports });
  }
  return { ...result, reports, closed: true };
}
