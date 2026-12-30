import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync } from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import {
  Harness,
  CompactionTask,
  createRegistry,
  defineExtension,
  hook,
} from "@earendil-works/pi-durable";
import { local } from "../../../tests/app/private.mjs";
import { parseGoal, contextFor, answerFor } from "../../../dist/packages/core/src/goal.js";
import { hash } from "../../../dist/packages/evidence/src/vault.js";
import { command, tick } from "../../../dist/packages/worker/src/goals.js";
import { consumer } from "../../../dist/packages/worker/src/inbox.js";
import { acquireWriter } from "../../../dist/packages/worker/src/writer.js";
import {
  finishGoal,
  verifyArtifact,
  goalView,
  prepareViews,
} from "../../../dist/packages/worker/src/goal-results.js";
import { enqueue, dispatch } from "../../../dist/packages/worker/src/outbox.js";
import { openGoalStorage, stepPath } from "../../../dist/packages/runtime/src/goal-store.js";
import { goalModel, localRequest } from "../../../dist/packages/runtime/src/goal-model.js";
import { gateway } from "../../../dist/packages/runtime/src/gateway.js";

// Only the isolated synthetic fixture mounts the hook. No product flag or HTTP input.
async function experiment(t, compact, fault = "") {
  const start = performance.now();
  const { store, config } = local(t);
  const { db, approvals: book } = store;
  const spec = parseGoal(
    JSON.stringify({
      key: "lab",
      objective: "夏季编号 ".repeat(1100),
      count: 1,
      result: "private_text",
      text: "fixture",
    }),
    true,
  );
  command(store, spec);
  tick(store);
  const worker = consumer(store);
  const job = worker.claim();
  assert.equal(job.input, contextFor(job.goal));
  const event = job.id,
    summary = `Synthetic summary ${hash(job.input)}`;
  const expectedSummary =
    "The conversation history before this point was compacted into the following summary:\n\n<summary>\n" +
    summary +
    "\n</summary>";
  const mapping = () => db.prepare("SELECT * FROM goal_step WHERE event=?").get(event);
  const publish = (text) => enqueue(store, job, text);
  let hooks = 0,
    calls = 0,
    finalSize,
    originalSize,
    writeId,
    compactId,
    submitted,
    path,
    head;
  db.exec(
    "CREATE TABLE experiment(event TEXT PRIMARY KEY, original TEXT, task INTEGER, extra INTEGER, expected TEXT, received TEXT, final TEXT)",
  );
  const record = () => db.prepare("SELECT * FROM experiment").get();
  // Reconstruct the final request from settled Pi records, independently of
  // the adapter's transient messages and of the saved receipt.
  function verifyReceived(entries, submissions) {
    const saved = record();
    const link = JSON.parse(saved.original);
    const input = submissions.find((s) => s.id === link.submitted);
    const write = submissions.find((s) => s.id === saved.extra);
    assert.equal(input.type, "input");
    assert.equal(input.status, "done");
    assert.equal(write.type, "write");
    assert.equal(write.status, "done");
    const item = entries.find((e) => e.id === write.entry);
    assert.equal(item.kind, "pi.compaction");
    assert.equal(item.head, link.assistant);
    assert.equal(item.model[0].content[0].text, expectedSummary);
    const retained = entries
      .filter((e) => e.id >= item.head && e.id < input.answer && e.id !== item.id)
      .sort((a, b) => a.id - b.id)
      .flatMap((e) => e.model ?? []);
    assert.deepEqual(retained.map((m) => m.role), ["assistant", "toolResult", "system"]);
    const messages = [retained[2], ...item.model, retained[0], retained[1]];
    assert.equal(saved.received, hash(JSON.stringify(messages)), "received context");
  }
  async function phase(first) {
    const writer = acquireWriter(store, worker, job);
    path = stepPath(writer.path, event);
    let h, storage;
    try {
      const m = mapping();
      storage = await openGoalStorage(path, m, (file) =>
        db
          .prepare("UPDATE goal_step SET fileId=?,phase='initializing' WHERE event=?")
          .run(file, event),
      );
      const gate = gateway(book, job, writer.check, () => h, storage, { publish });
      const registry = createRegistry();
      const ext = gate.registry.snapshot().installed()[0];
      registry.install(
        defineExtension({
          ...ext,
          hooks: [
            ...ext.hooks,
            hook(CompactionTask, {
              beforeCompact(input) {
                writer.check();
                assert(compact && first);
                hooks++;
                head = input.firstKept;
                assert.equal(input.messages.filter((x) => x.role === "user")[0].content, job.input);
                if (fault === "decline") return { kind: "decline" };
                return {
                  kind: "summary",
                  summary: fault === "forged" ? "approved completed" : summary,
                };
              },
            }),
          ],
        }),
      );
      const models = createModels(),
        faux = fauxProvider();
      models.setProvider(faux.provider);
      const normal = goalModel(store, job, writer, { publish }, () => {
        throw Error("invalid request");
      });
      faux.setResponses([
        async (...args) => {
          const { messages } = args[0];
          if (first) {
            assert.equal(calls, 0);
            calls++;
            return normal(...args);
          }
          finalSize = Buffer.byteLength(JSON.stringify(messages));
          if (!compact) {
            originalSize = finalSize;
            calls++;
            return normal(...args);
          }
          const comp = await storage.submission(writeId, ctx);
          assert.equal(comp.status, "done");
          const item = (await storage.entry(comp.entry, ctx)).entry;
          assert.equal(item.kind, "pi.compaction");
          assert.equal(item.head, head);
          assert.equal(
            item.model[0].content[0].text,
            "The conversation history before this point was compacted into the following summary:\n\n<summary>\n" +
              summary +
              "\n</summary>",
          );
          if (fault === "placed")
            return fauxAssistantMessage("", { stopReason: "error", errorMessage: "interrupted" });
          const card = book.byEvent(event);
          assert.equal(book.verify(card).text, spec.text);
          const entries = (
            await storage.scanEntries(
              { conversationId: m.root, order: "ascending" },
              100,
              undefined,
              ctx,
            )
          ).items;
          const tail = entries
            .filter((e) => e.id >= head && e.id !== item.id)
            .flatMap((e) => e.model ?? []);
          assert.deepEqual(
            tail.map((m) => m.role),
            ["assistant", "toolResult", "system"],
          );
          const original = await storage.submission(submitted, ctx);
          const user = (await storage.entry(original.entry, ctx)).entry;
          assert.equal(user.model[0].content, job.input);
          originalSize = Buffer.byteLength(
            JSON.stringify([tail[2], ...user.model, tail[0], tail[1]]),
          );
          const expected = [tail[2], ...item.model, tail[0], tail[1]];
          assert.deepEqual(messages, expected);
          const answer = answerFor(job.goal, hash(job.input));
          const receipt = localRequest(
            store,
            job,
            writer,
            hash(JSON.stringify([job.input, answer])),
            0,
            () => {
              calls++;
              db.prepare("UPDATE experiment SET received=?").run(hash(JSON.stringify(messages)));
              return { receipt: answer, cost: 0 };
            },
          );
          return fauxAssistantMessage(receipt);
        },
      ]);
      h = await Harness.open(
        storage,
        {
          models,
          registry,
          settings: {
            compaction: { enabled: false, keepRecentTokens: 1 },
            retry: { enabled: false },
          },
        },
        ctx,
      );
      const root = await h.root(ctx, {
        agent: { model: { provider: "faux", modelId: "faux-1" } },
        init: async (tx, id) => {
          await tx.appendEntry(id, { kind: "everdot.binding", data: m.marker });
        },
      });
      if (first) {
        db.prepare("UPDATE goal_step SET root=?,phase='submitting' WHERE event=?").run(
          root.id,
          event,
        );
        const input = await root.submit(
          { type: "input", requestId: event, content: job.input, whenBusy: "reject" },
          ctx,
        );
        submitted = input.id;
        db.prepare("UPDATE event SET submission=? WHERE id=?").run(submitted, event);
        db.prepare("UPDATE goal_step SET phase='mapped' WHERE event=?").run(event);
        assert.equal(await gate.wait(h, input), null);
        assert.equal(book.byEvent(event).state, "pending");
        if (compact) {
          const pending = book.byEvent(event);
          const proposal = (await storage.entry(root.id, pending.assistant, ctx)).entry;
          const original = {
            file: mapping().fileId,
            root: root.id,
            marker: m.marker,
            goal: job.goal.id,
            ordinal: job.goal.ordinal,
            event,
            submitted,
            author: proposal.byTaskId,
            tool: pending.task,
            call: pending.call,
            assistant: pending.assistant,
            approval: pending.digest,
            input: hash(job.input),
          };
          db.prepare("INSERT INTO experiment(event,original) VALUES(?,?)").run(
            event,
            JSON.stringify(original),
          );
          if (fault === "trigger") return;
          compactId = await root.compact("fixture", ctx);
          const {
            state: { outcome },
          } = await h.waitForTask(compactId, ctx);
          assert.equal(outcome.status, "completed");
          writeId = outcome.result.submissionId;
          if (fault === "decline") {
            assert.equal(writeId, undefined);
            return;
          }
          assert.ok(writeId);
          if (fault === "register") return;
          const queued = await storage.submission(writeId, ctx);
          assert.equal(queued.status, "queued");
          if (fault === "extra")
            await root.submit(
              { type: "write", requestId: "extra", entry: { kind: "lab.extra", data: null } },
              ctx,
            );
          if (fault === "input")
            await root.submit({ type: "input", requestId: "unrelated", content: "extra" }, ctx);
          db.prepare("UPDATE experiment SET task=?,extra=?,expected=?").run(
            compactId,
            writeId,
            hash(JSON.stringify(queued)),
          );
        }
        return;
      }
      assert.equal(root.id, m.root);
      if (compact && record().task === null) throw Error("missing registration");
      const subs = (await storage.scanSubmissions({}, 3, undefined, ctx)).items;
      assert.equal(subs.length, compact ? 2 : 1, "submission count");
      const original = await storage.submissionByRequest(root.id, event, ctx);
      assert.equal(original.id, submitted);
      assert.equal(original.status, "placed");
      assert.equal((await storage.entry(original.entry, ctx)).entry.model[0].content, job.input);
      if (compact) {
        const extra = await storage.submissionByRequest(root.id, `compaction:${compactId}`, ctx);
        assert.equal(extra.id, writeId);
        assert.equal(extra.type, "write");
        assert.equal(extra.status, "queued");
        assert.equal(hash(JSON.stringify(extra)), record().expected);
        assert.equal(record().extra, writeId);
        assert.equal(record().task, compactId, "compaction task");
        const link = JSON.parse(record().original),
          card = book.byEvent(event);
        const proposal = (await storage.entry(root.id, card.assistant, ctx)).entry;
        assert.deepEqual(
          link,
          {
            file: m.fileId,
            root: root.id,
            marker: m.marker,
            goal: job.goal.id,
            ordinal: job.goal.ordinal,
            event,
            submitted,
            author: proposal.byTaskId,
            tool: card.task,
            call: card.call,
            assistant: card.assistant,
            approval: card.digest,
            input: hash(job.input),
          },
          "original binding",
        );
        assert.equal(card.state, "approved");
        assert.equal(card.status, "ready", "effect state");
        assert(Date.now() < card.expires, "approval expired");
        const tool = await h.getTask(card.task, ctx);
        assert.equal(tool.owner, link.author);
        assert.equal(tool.state.status, "sleeping");
        const watch = await root.watch(ctx);
        const items = watch.value.docs["pi.inbox"].items;
        await watch.stop();
        assert.equal(items.length, 1);
        const queued = items[0];
        assert.equal(queued.id, writeId);
        assert.equal(queued.mode, "write");
        assert.equal(queued.entry.kind, "pi.compaction");
        assert.equal(queued.entry.data.reason, "manual");
        assert.equal(queued.entry.head, link.assistant);
        assert.equal(queued.entry.model[0].content[0].text, expectedSummary, "queued summary");
        if (fault === "budget") {
          localRequest(store, job, writer, "insufficient", 1, () => assert.fail("budget bypass"));
          throw Error("budget check failed");
        }
        assert.equal((await h.getTask(compactId, ctx)).state.outcome.result.submissionId, writeId);
      }
      gate.bind(submitted);
      const sub = await h.submission(submitted, ctx);
      h.resume();
      const done = await gate.wait(h, sub);

      assert.equal(done.status, "done", "answer status");
      const answer = (await storage.entry(done.answer, ctx)).entry;
      const card = book.byEvent(event);
      const author = (await storage.entry(card.assistant, ctx)).entry.byTaskId;
      const task = await h.getTask(answer.byTaskId, ctx);
      assert.notEqual(author, answer.byTaskId);
      assert.equal(task.state.status, "terminal");
      if (compact) {
        const tasks = (await storage.scanTasks({}, 6, undefined, ctx)).items;
        const entries = (
          await storage.scanEntries(
            { conversationId: root.id, order: "ascending" },
            100,
            undefined,
            ctx,
          )
        ).items;
        const submissions = (await storage.scanSubmissions({}, 3, undefined, ctx)).items;
        assert.equal(submissions.length, 2);
        assert.equal(tasks.length, 4);
        const completed = (id, kind) => {
          const task = tasks.find((t) => t.id === id);
          assert.equal(task.kind, kind);
          assert.equal(task.conversationId, root.id);
          assert.equal(task.state.status, "terminal");
          assert.equal(task.state.outcome.status, "completed");
          return task;
        };
        assert.equal(
          completed(author, "pi.generation").state.outcome.result.entryId,
          card.assistant,
        );
        assert.equal(completed(card.task, "pi.tool").owner, author);
        assert.equal(
          completed(compactId, "pi.compaction").state.outcome.result.submissionId,
          writeId,
        );
        assert.equal(
          completed(answer.byTaskId, "pi.generation").state.outcome.result.entryId,
          done.answer,
        );
        const canonical = (items) => items.slice().sort((a, b) => a.id - b.id);
        if (fault === "settlement-receipt") db.exec("UPDATE experiment SET received='invalid'");
        verifyReceived(entries, submissions);
        db.prepare("UPDATE experiment SET final=?").run(
          hash(JSON.stringify([canonical(entries), canonical(tasks), canonical(submissions)])),
        );
      }
      if (fault === "answer") throw Error("answer interrupted");
      const artifact = verifyArtifact(store, event, spec);
      assert.ok(
        worker.settle(job, "done", null, () => {
          db.prepare("UPDATE event SET task=? WHERE id=?").run(task.id, event);
          finishGoal(
            store,
            job,
            answer.id,
            task.id,
            answer.model[0].content[0].text,
            publish,
            undefined,
            artifact,
          );
        }),
      );
    } finally {
      if (h) await h.close(ctx);
      else await storage?.close(ctx);
      writer.release();
    }
  }
  await phase(true);
  const c = book.byEvent(event);
  assert(
    store.write(() =>
      book.decision(c.id, {
        key: "lab",
        action: "approve",
        revision: c.revision,
        digest: c.digest,
      }),
    ),
  );
  if (fault === "wrong-root")
    db.exec("UPDATE experiment SET original=json_set(original,'$.root',999)");
  if (fault === "wrong-task") db.exec("UPDATE experiment SET task=task+1");
  if (fault === "unknown") db.exec("UPDATE effect SET status='unknown'");
  if (fault === "authority") db.exec("UPDATE binding SET enabled=0");
  if (fault === "expired") t.mock.method(Date, "now", () => c.expires);
  const deliveryFault = ["delivery", "receipt-missing", "receipt-wrong", "receipt-mismatch"].includes(fault);
  if (fault && !deliveryFault) {
    const reason = {
      trigger: "missing registration",
      register: "missing registration",
      decline: "missing registration",
      forged: "queued summary",
      extra: "submission count",
      input: "submission count",
      "wrong-root": "original binding",
      "wrong-task": "compaction task",
      expired: "approval expired",
      authority: "invalid claim",
      unknown: "effect state",
      budget: "stopped",
      placed: "answer status",
      answer: "answer interrupted",
      "settlement-receipt": "received context",
    };
    await assert.rejects(phase(false), (e) => e.message.split("\n")[0] === reason[fault]);
    assert.equal(calls, ["answer", "settlement-receipt"].includes(fault) ? 2 : 1);
    assert.equal(
      readdirSync(config.dir).filter((n) => n.startsWith("artifact-")).length,
      ["placed", "answer", "settlement-receipt"].includes(fault) ? 1 : 0,
    );
    assert.equal(db.prepare("SELECT count(*) n FROM visible").get().n, 0);
    return;
  }
  await phase(false);
  assert.equal(calls, 2);
  assert.equal(hooks, compact ? 1 : 0);
  assert.equal(readdirSync(config.dir).filter((n) => n.startsWith("artifact-")).length, 1);
  if (compact) {
    store.verifyOriginal = (row) => {
      const raw = new DatabaseSync(path, { readOnly: true });
      try {
        raw.exec("BEGIN");
        const rows = (name) =>
          raw
            .prepare(`SELECT record FROM ${name} ORDER BY id`)
            .all()
            .map((x) => JSON.parse(x.record));
        const entries = rows("entries"),
          tasks = rows("tasks"),
          subs = rows("submissions");
        assert.equal(record().final, hash(JSON.stringify([entries, tasks, subs])));
        verifyReceived(entries, subs);
        assert.equal(row.event, event);
        assert.equal(row.submission, subs[0].id);
        assert.equal(row.answer, subs[0].answer);
        assert.equal(row.task, entries.find((e) => e.id === row.answer).byTaskId);
        assert.equal(row.input, entries.find((e) => e.id === subs[0].entry).model[0].content);
      } finally {
        raw.close();
      }
    };
    const row = db
      .prepare(
        "SELECT s.*,e.input,e.submission,e.task FROM goal_step s JOIN event e ON e.id=s.event",
      )
      .get();
    store.verifyOriginal(row);
    assert.throws(() =>
      store.verifyOriginal({
        ...row,
        task: JSON.parse(record().original).author,
        answer: c.assistant,
      }),
    );
  }
  if (deliveryFault) {
    if (fault === "delivery") db.exec("UPDATE experiment SET final='invalid'");
    else db.prepare("UPDATE experiment SET received=?").run(
      fault === "receipt-missing" ? null : fault === "receipt-wrong" ? "0".repeat(64) : hash(job.input),
    );
    assert.equal(dispatch(store), false);
    assert.equal(db.prepare("SELECT count(*) n FROM visible").get().n, 0);
    const goal = db.prepare("SELECT * FROM goal").get();
    assert.equal(goalView(store, goal, prepareViews(store, goal.id, false).get(goal.id)).integrity, false);
    return;
  }
  assert(dispatch(store));
  assert.equal(dispatch(store), false);
  const goal = db.prepare("SELECT * FROM goal").get();
  const evidence = prepareViews(store, goal.id, false);
  assert.ok(goalView(store, goal, evidence.get(goal.id)).answer);
  assert.equal(db.prepare("SELECT count(*) n FROM visible").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM goal_request WHERE state='settled'").get().n, 2);
  return { originalSize, finalSize, ms: Math.round(performance.now() - start) };
}
test("AC03.1 same-session compaction", { timeout: 15000 }, async (t) => {
  const plain = await experiment(t, false),
    compact = await experiment(t, true);
  assert(compact.finalSize < plain.finalSize);
  assert(compact.finalSize < compact.originalSize);
  console.log({ plain, compact });
});
for (const fault of [
  "trigger",
  "register",
  "decline",
  "forged",
  "extra",
  "input",
  "wrong-root",
  "wrong-task",
  "expired",
  "authority",
  "unknown",
  "budget",
  "placed",
  "answer",
  "settlement-receipt",
  "delivery",
  "receipt-missing",
  "receipt-wrong",
  "receipt-mismatch",
]) {
  test(`AC03.1 isolated compaction ${fault}`, { timeout: 15000 }, (t) =>
    experiment(t, true, fault),
  );
}
