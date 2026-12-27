import test from "node:test";
import { fork } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireWriter } from "../../dist/packages/worker/src/writer.js";
import { reserveLog } from "../../dist/packages/worker/src/log.js";
import { logLimit } from "../../dist/packages/core/src/approval.js";
import assert from "node:assert/strict";
import { Harness, hook, ToolTask, defineExtension } from "@earendil-works/pi-durable";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { local } from "./private.mjs";
import { meter, piChallenge } from "./p2-boundaries.mjs";

test("AC01.4 P2-R5 second C1 connection contends before first insert", (t) => {
  const { store, config, connect } = local(t);
  const { book, counts } = meter(t, store, config);
  const peer = connect(),
    other = meter(t, peer, config);
  const event = store.accept({ key: "test", text: "synthetic" }).id;
  const w = consumer(store),
    job = w.claim(),
    writer = acquireWriter(store, w, job);
  try {
    store.db.exec("UPDATE event SET submission=8");
    peer.db.exec("PRAGMA busy_timeout=0");
    const first = { event, submission: 8, task: 12, assistant: 10, call: "a", text: "a" };
    const second = { ...first, task: 13, call: "b", text: "b" };
    const compete = () => other.book.propose(job, second, writer.check);
    let hits = 0;
    const card = book.propose(job, first, () => {
      writer.check();
      if (hits) return;
      assert.equal(store.db.isTransaction, true);
      assert.equal(book.byEvent(event), undefined);
      assert.equal(other.book.byEvent(event), undefined);
      assert.throws(compete, { errcode: 5 });
      hits++;
    });
    assert.equal(compete(), null);
    const vote = { key: "deny", action: "deny", revision: 1, digest: card.digest };
    assert.equal(store.write(() => book.decision(card.id, vote)).state, "denied");
    assert.equal(compete(), null);
    assert.equal(
      peer.write(() => other.book.decision("second", { ...vote, key: "b", action: "approve" })),
      null,
    );
    assert.equal(other.book.invoke(job, second, writer.check), "blocked");
    assert.equal(peer.db.prepare("SELECT count(DISTINCT effectKey) n FROM intent").get().n, 1);
    assert.equal(peer.db.prepare("SELECT count(*) n FROM decision").get().n, 1);
    report({
      branch: "c1_lock",
      hits,
      extraCalls: counts().calls + other.counts().calls,
      extraEffects: counts().effects,
    });
  } finally {
    writer.release();
  }
});

test("AC03.3 P2-R5 final log byte contested across processes and never refunded", async (t) => {
  const { store, config, connect } = local(t);
  const event = store.accept({ key: "test", text: "synthetic" }).id;
  const auditCount = () =>
    store.db.prepare("SELECT count(*) n FROM audit WHERE kind='claimed'").get().n;
  const { counts } = meter(t, store, config);
  assert.ok(reserveLog(store, event, logLimit - 1));
  store.db.exec("PRAGMA busy_timeout=0");
  const child = fork(new URL("./p2-log-child.mjs", import.meta.url), [], {
    execArgv: [],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  const message = () =>
    Promise.race([once(child, "message", { signal: AbortSignal.timeout(15000) }), exited]);
  let hits = 0;
  try {
    child.send({ config, event });
    assert.equal((await message())[0], "reserved");
    assert.throws(() => reserveLog(store, event, 1), { errcode: 5 });
    hits++;
    const committed = message();
    writeFileSync(join(config.dir, "release"), "go");
    assert.equal((await committed)[0], "committed");
  } finally {
    child.kill("SIGKILL");
    assert.deepEqual(await exited, [null, "SIGKILL"]);
  }
  const reopened = connect();
  assert.equal(reserveLog(reopened, event, 1), false);
  const row = reopened.db.prepare("SELECT used,dropped,omitted FROM diagnostic").get();
  assert.deepEqual({ ...row }, { used: logLimit, dropped: 1, omitted: 1 });
  report({
    branch: "log_lock",
    hits,
    signal: "SIGKILL",
    ...row,
    extraCalls: auditCount(),
    extraEffects: counts().effects,
  });
});

function report(row) {
  assert.ok(row.hits > 0);
  assert.equal(row.extraCalls, 0);
  assert.equal(row.extraEffects, 0);
  console.log(`P2_BOUNDARY ${JSON.stringify(row)}`);
}
for (const mode of ["parallel", "sequential"])
  test(`AC01.4 P2-R5 duplicate Pi call IDs ${mode}`, async (t) =>
    report(await piChallenge(t, mode, true)));
test("AC01.2 P2-R5 forged signal reaches pending Pi task", async (t) =>
  report(await piChallenge(t, "parallel")));

for (const method of ["install", "append"])
  test(`AC01.2 P2-R5 trailing hook ${method} on approved resume`, async (t) => {
    const { store, config } = local(t);
    const { book, counts } = meter(t, store, config);
    const host = { ...store, approvals: book };
    const event = host.accept({ key: "test", text: "/save 42" }).id;
    const w = consumer(host);
    const options = { publish: () => {} };
    await execute(host, w, w.claim(), options);
    const i = book.byEvent(event);
    assert.equal(
      host.write(() =>
        book.decision(i.id, { action: "approve", key: "d", revision: 1, digest: i.digest }),
      ).state,
      "approved",
    );
    const open = Harness.open;
    let hits = 0,
      ran = 0;
    t.mock.method(Harness, "open", async (storage, opts, ctx) => {
      const registry = opts.registry,
        ext = registry.snapshot().extension("private");
      const tail = hook(ToolTask, {
        beforeTool() {
          ran++;
          return { arguments: { text: 42 } };
        },
      });
      assert.equal(ext.hooks.length, 1);
      hits++;
      if (method === "install")
        registry.install(defineExtension({ ...ext, hooks: [...ext.hooks, tail] }));
      else ext.hooks.push(tail);
      return open(storage, opts, ctx);
    });
    await assert.rejects(execute(host, w, w.claim(), options), TypeError);
    assert.equal(hits, 1);
    assert.equal(ran, 0);
    assert.equal(book.byId(i.id).status, "ready");
    assert.equal(store.read()[0].state, "review");
    const { calls, effects } = counts();
    report({ branch: `tail_${method}`, hits, extraCalls: calls, extraEffects: effects });
  });
