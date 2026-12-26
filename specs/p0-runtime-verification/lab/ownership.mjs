import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

// Two independent hosts. Coordination rows are barriers, never a replacement for SDK storage.
export async function compete({ dir, step }) {
  const control = new DatabaseSync(join(dir, 'host.sqlite'));
  const guard = new DatabaseSync(join(dir, 'A-owner.sqlite'));
  const reports = [];
  const record = { reports, opens: 0, commits: 0, models: 0 };
  let harness, root, holdCommit = false;
  const mark = (name, value = 1) =>
    control.prepare('INSERT INTO barrier VALUES (?,?)').run(name, value);
  const get = name => control.prepare('SELECT value FROM barrier WHERE name=?').get(name)?.value;
  async function wait(name) {
    const until = performance.now() + 10000;
    while (get(name) === undefined) {
      if (performance.now() > until) throw Error('missing barrier ' + name);
      await delay(5);
    }
    return get(name);
  }
  function acquire() {
    // A separate file per Session. No waiting or forced takeover on lease timeout.
    try { guard.exec('BEGIN IMMEDIATE'); return true; }
    catch (error) {
      if (error.errcode === 5) return false; // SQLITE_BUSY
      throw error;
    }
  }
  const epoch = () => control.prepare('SELECT epoch FROM owner').get().epoch;
  async function open(expected) {
    const row = control.prepare('UPDATE owner SET epoch=epoch+1 WHERE epoch=? RETURNING epoch').get(expected);
    assert.equal(row.epoch, expected + 1);
    record.epoch = row.epoch;
    record.opens++;
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    faux.setResponses([() => {
      record.models++;
      holdCommit = expected === 0;
      return fauxAssistantMessage('answer-' + record.epoch);
    }]);
    const storage = await openNodeSqliteStorage(join(dir, 'A.sqlite'));
    // Pause a real background commit without changing its inputs, result or authorization.
    const commit = storage.commit.bind(storage);
    storage.commit = async (...args) => {
      if (holdCommit) {
        holdCommit = false;
        mark('committing');
        await wait('busyDuringCommit');
      }
      const result = await commit(...args);
      record.commits++;
      return result;
    };
    harness = await Harness.open(storage, { models, registry: createRegistry(),
      onReport: report => reports.push(report.kind) }, ctx);
    root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
  }
  const submit = key => root.submit({ type: 'input', requestId: key, content: key }, ctx);
  const history = async () => (await root.entries({ order: 'ascending' }, 50, undefined, ctx))
    .items.map(e => [e.id, e.kind, e.byTaskId ?? null]);
  async function close() {
    await harness.close(ctx);
    harness = undefined;
    guard.exec('ROLLBACK');
  }

  try {
    control.exec('PRAGMA busy_timeout=3000');
    guard.exec('PRAGMA busy_timeout=0');
    mark(step);
    await wait(step === 'host-A' ? 'host-B' : 'host-A');
    if (acquire()) {
      record.role = 'former';
      await open(0);
      const pending = await submit('req-1');
      mark('admitted', pending.id);
      // Keep a queued submission with the original host token and handle across handoff.
      const paused = { epoch: record.epoch, key: 'old-queued' };
      mark('paused');
      await wait('busyDuringCommit');
      assert.equal((await pending.wait(ctx)).status, 'done');
      record.submission = pending.id;
      record.beforeTransfer = await history();
      await close();
      const commitsAtClose = record.commits;
      mark('released');
      await wait('transferred');
      record.current = epoch();
      record.dispatch = paused.epoch === record.current ? (await submit(paused.key)).id : 'stale';
      // Adversarial direct attempt as well as host-side rejection.
      await assert.rejects(() => submit('old-direct'), /Session is closed/);
      record.closedHandle = 'rejected';
      record.staleCommits = record.commits - commitsAtClose;
      mark('resumed');
    } else {
      record.role = 'successor';
      await wait('paused');
      await wait('committing');
      record.blockedWhilePending = !acquire();
      assert.equal(record.blockedWhilePending, true);
      assert.equal(epoch(), 1);
      assert.equal(record.opens, 0);
      mark('busyDuringCommit');
      await wait('released');
      assert.equal(acquire(), true);
      await open(1);
      record.beforeResume = await history();
      mark('transferred');
      await wait('resumed');
      record.afterResume = await history();
      assert.deepEqual(record.afterResume, record.beforeResume);
      const retry = await submit('req-1');
      record.retry = retry.id;
      assert.equal(retry.id, get('admitted'));
      assert.equal((await retry.wait(ctx)).status, 'done');
      assert.deepEqual(await history(), record.beforeResume);
      const next = await submit('req-2');
      assert.equal((await next.wait(ctx)).status, 'done');
      record.next = next.id;
      record.final = await history();
      await close();
    }
    return { ...record, closed: true };
  } finally {
    try { if (harness) await harness.close(ctx); }
    finally { guard.close(); control.close(); }
  }
}
