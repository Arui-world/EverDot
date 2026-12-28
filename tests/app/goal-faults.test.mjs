import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { restoreSchema6 } from "./fixture.mjs";
import { local, proposal } from "./private.mjs";
import { parseGoal } from "../../dist/packages/core/src/goal.js";
import { command, getGoal, tick } from "../../dist/packages/worker/src/goals.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { enqueue, dispatch } from "../../dist/packages/worker/src/outbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { acquireWriter } from "../../dist/packages/worker/src/writer.js";
import { recoverRequests } from "../../dist/packages/worker/src/goal-billing.js";
import { localRequest } from "../../dist/packages/runtime/src/goal-model.js";
const base = { key: "safe", objective: "sample", count: 1, result: "record", maxCostMicroCny: 10 };
function setup(t, spec = base) {
  const scope = local(t),
    { store } = scope;
  const id = command(store, parseGoal(JSON.stringify(spec), true)).id;
  return { ...scope, id, state: () => getGoal(store.db, id) };
}
function child(config, point, now) {
  const p = fork(new URL("./goal-child.mjs", import.meta.url), [], {
    execArgv: [],
    windowsHide: true,
  });
  p.send({ config, point, now });
  return p;
}
async function compete(config, point, now) {
  const p = child(config, point, now);
  const r = once(p, "message", { signal: AbortSignal.timeout(10000) });
  assert.equal((await once(p, "exit"))[0], 0);
  return (await r)[0];
}
async function cut(config, point) {
  const p = child(config, point),
    exited = once(p, "exit");
  const mark = join(config.dir, `at-${point}`);
  try {
    for (let i = 0; i < 1000 && !existsSync(mark) && p.exitCode === null; i++) await delay(10);
    assert(existsSync(mark), point);
  } finally {
    p.kill("SIGKILL");
    assert.equal((await exited)[1], "SIGKILL");
  }
}
test("AC01.2 CR05 competing scans drain multiple batches without duplicates", async (t) => {
  const { store, config } = setup(t);
  for (let index = 1; index < 205; index++)
    command(store, parseGoal(JSON.stringify({ ...base, key: `timer${index}` }), true));
  const now = Date.now();
  const counts = await Promise.all([compete(config, "tick", now), compete(config, "tick", now)]);
  assert.equal(counts[0] + counts[1], 205);
  assert.equal(
    store.db
      .prepare("SELECT count(distinct goal) n FROM goal_step WHERE deadline=?")
      .get(now + 1800000).n,
    205,
  );
  assert.equal(tick(store, now), 0);
});
test("AC01.2 independent timer writers, first claim expiry and clock rollback", async (t) => {
  const { config, store, state, id } = setup(t);
  const now = Date.now();
  assert.equal(
    (await Promise.all([compete(config, "tick", now), compete(config, "tick", now)])).reduce(
      (a, b) => a + b,
    ),
    1,
  );
  assert.throws(() => tick(store, now - 1));
  command(store, { action: "pause", revision: state().revision, key: "pause" }, id, now + 1);
  tick(store, now + 1800000);
  assert.equal(state().reason, "timeout");
  assert.equal(state().runs, 0);
  assert.equal(consumer(store).claim(), null);
});
for (const point of [
  "mapping",
  "empty",
  "registered",
  "root",
  "submitted",
  "reserved",
  "armed",
  "received",
  "priced",
  "settled",
  "outbox",
  "visible",
  "delivered",
])
  test(`AC02.1 actual Goal SIGKILL ${point}`, { timeout: 20000 }, async (t) => {
    const { config, store, connect, state } = setup(t);
    tick(store);
    await cut(config, point);
    store.db.exec("UPDATE inbox SET expires=0");
    const ambiguous = ["armed", "received"].includes(point);
    for (let i = 0; i < 2; i++) {
      const s = connect(),
        w = consumer(s),
        job = w.claim();
      if (job) await execute(s, w, job, { publish: (text) => enqueue(s, job, text) });
      dispatch(s);
    }
    const { db } = store;
    assert.equal(state().runs, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM goal_step").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM visible").get().n, ambiguous ? 0 : 1);
    assert.equal(db.prepare("SELECT count(*) n FROM goal_request WHERE state<>'void'").get().n, 1);
    if (ambiguous) assert.equal(db.prepare("SELECT state FROM event").get().state, "review");
    else assert.equal(state().state, "completed");
  });
for (const at of ["root", "ready", "priced"])
  for (const swap of [false, true])
    test(`AC04.1 P3 never replace an initialized database ${at}${swap}`, async (t) => {
      const { config, store } = setup(t);
      tick(store);
      await cut(config, at);
      store.db.exec("UPDATE inbox SET expires=0");
      const job = consumer(store);
      const j = job.claim();
      const path = join(config.dir, `${store.session}.sqlite.${j.id}`);
      renameSync(path, `${path}.old`);
      if (swap) writeFileSync(path, "");
      await execute(store, job, j, { publish: () => assert.fail() });
      assert.equal(store.db.prepare("SELECT state FROM event").get().state, "review");
      assert.equal(existsSync(path), swap);
      assert.equal(
        store.db.prepare("SELECT count(*) n FROM attempt").get().n,
        at === "priced" ? 1 : 0,
      );
    });
for (const kind of ["normal", "unknown", "too costly", "priced", "reserved", "armed"])
  test(`AC02.2 P3 metered fixture ${kind}`, (t) => {
    const { store, state } = setup(t);
    tick(store);
    const w = consumer(store),
      job = w.claim(),
      writer = acquireWriter(store, w, job);
    let calls = 0;
    const request = () =>
      localRequest(
        store,
        job,
        writer,
        "digest",
        kind === "too costly" ? 11 : 10,
        () => {
          calls++;
          return { receipt: "ok", cost: kind === "unknown" ? null : 7 };
        },
        (p) => {
          if (p === kind) throw Error("cut");
        },
      );
    try {
      if (kind === "normal") {
        assert.equal(request(), "ok");
        assert.equal(request(), "ok");
      } else assert.throws(request);
      for (let i = 0; i < 2; i++) store.write(() => recoverRequests(store, job.id));
      assert.equal(state().used, ["normal", "priced"].includes(kind) ? 7 : 0);
      assert.equal(state().reserved, ["unknown", "armed"].includes(kind) ? 10 : 0);
      assert.equal(calls, ["normal", "priced", "unknown"].includes(kind) ? 1 : 0);
    } finally {
      writer.release();
    }
  });
test("AC03.2 earlier A may not pass B in flight or unknown", async (t) => {
  const { config, store } = setup(t, { ...base, result: "private_text", text: "a" });
  tick(store);
  const w = consumer(store),
    a = w.claim();
  await execute(store, w, a, { publish: () => assert.fail() });
  const card = store.approvals.byEvent(a.id);
  store.accept({ key: "b", text: "/save b" });
  const b = w.claim();
  await execute(store, w, b, { publish: () => assert.fail() });
  const other = store.approvals.byEvent(b.id);
  const approve = (c) =>
    store.write(() =>
      store.approvals.decision(c.id, {
        key: c.id,
        action: "approve",
        digest: c.digest,
        revision: c.revision,
      }),
    );
  approve(other);
  const active = w.claim();
  assert.equal(active.id, b.id);
  approve(card);
  assert.equal(await compete(config, "contend"), true);
  await execute(store, w, active, {
    checkpoint: (p) => {
      if (p === "claimed") throw Error("cut");
    },
    publish: () => assert.fail(),
  });
  assert.equal(store.approvals.byEvent(b.id).status, "inflight");
  assert.equal(await compete(config, "contend"), true);
  store.approvals.reconcile(true);
  assert.equal(store.approvals.byEvent(b.id).status, "unknown");
  assert.equal(await compete(config, "contend"), true);
  assert.equal(store.db.prepare("SELECT count(*) n FROM run WHERE event=?").get(a.id).n, 1);
});
for (const phase of ["pending", "approved", "inflight", "unknown", "confirmed"])
  test(`AC04.1 migration preserves old ${phase} approvals`, (t) => {
    const { db, book, card, writer, connect, decide, invoke, source } = proposal(t);
    try {
      if (phase !== "pending") decide();
      if (phase === "confirmed") invoke();
      if (["inflight", "unknown"].includes(phase))
        assert.throws(() =>
          invoke(source, (p) => {
            if (p === "claimed") throw Error("cut");
          }),
        );
    } finally {
      writer.release();
    }
    if (phase === "unknown") book.reconcile(true);
    const original = book.byId(card.id);
    assert.equal(original.status ?? original.state, phase === "approved" ? "ready" : phase);
    restoreSchema6(db);
    const upgraded = connect();
    assert.deepEqual(upgraded.approvals.byId(card.id), original);
    assert.equal(upgraded.db.prepare("PRAGMA user_version").get().user_version, 7);
    if (phase === "confirmed") assert.equal(upgraded.approvals.verify(original).text, source.text);
  });
test("AC02.2 two-step entry limit and one last reservation under contention", (t) => {
  const { store, connect, state } = setup(t);
  tick(store);
  const w = consumer(store),
    job = w.claim(),
    writer = acquireWriter(store, w, job);
  const rival = consumer(connect());
  let calls = 0;
  const request = (digest, price) =>
    localRequest(
      store,
      job,
      writer,
      digest,
      price,
      () => {
        calls++;
        return { cost: price, receipt: digest };
      },
      (point) => {
        if (point === "reserved") {
          assert.equal(rival.claim(), null);
          assert.equal(state().used + state().reserved <= 10, true);
        }
      },
    );
  try {
    assert.equal(request("one", 3), "one");
    assert.equal(request("two", 7), "two");
    assert.throws(() => request("three", 0), /stopped/);
    assert.equal(state().used, 10);
    assert.equal(state().reserved, 0);
    assert.equal(state().reason, "steps");
    assert.equal(calls, 2);
  } finally {
    writer.release();
  }
});
test("AC03.2 a paused expired owner retains host exclusivity until release", (t) => {
  const { store, connect, state, id } = setup(t);
  tick(store);
  const w = consumer(store),
    job = w.claim(),
    writer = acquireWriter(store, w, job);
  const other = connect(),
    rival = consumer(other);
  try {
    command(other, { key: "pause", action: "pause", revision: state().revision }, id);
    other.accept({ key: "b", text: "next" });
    other.db.exec("UPDATE inbox SET expires=0");
    assert.equal(rival.claim(), null);
  } finally {
    writer.release();
  }
  assert.equal(rival.claim().input, "next");
});
for (const mismatch of ["session", "answer"])
  test(`AC03.3 two valid independent goals cannot exchange ${mismatch}`, async (t) => {
    const privateGoal = mismatch === "session";
    const spec = privateGoal ? { ...base, result: "private_text", text: "sample" } : base;
    const { store, config } = setup(t, spec);
    const { db } = store;
    tick(store);
    const w = consumer(store);
    const run = async () => {
      const j = w.claim();
      assert.ok(j);
      await execute(store, w, j, { publish: (text) => enqueue(store, j, text) });
      return j;
    };
    const a = await run();
    command(store, parseGoal(JSON.stringify({ ...spec, objective: "second", key: "b" }), true));
    tick(store);
    const b = await run();
    assert.notEqual(a.id, b.id);
    if (privateGoal) {
      const ca = store.approvals.byEvent(a.id),
        cb = store.approvals.byEvent(b.id);
      assert.equal(ca.task, cb.task);
      assert.equal(ca.submission, cb.submission);
      assert.notEqual(ca.id, cb.id);
      const path = (j) => join(config.dir, `${store.session}.sqlite.${j.id}`);
      renameSync(path(a), `${path(a)}.original`);
      renameSync(path(b), path(a));
      store.write(() =>
        store.approvals.decision(ca.id, {
          key: "a",
          revision: ca.revision,
          digest: ca.digest,
          action: "approve",
        }),
      );
      const retried = await run();
      assert.equal(retried.id, a.id);
      assert.equal(db.prepare("SELECT state FROM event WHERE id=?").get(a.id).state, "review");
      assert.equal(store.approvals.byEvent(a.id).status, "ready");
      assert.equal(
        db.prepare("SELECT count(*) n FROM effect WHERE claimed IS NOT NULL").get().n,
        0,
      );
    } else {
      const aText = db.prepare("SELECT record FROM goal_step WHERE event=?").get(a.id).record;
      const bText = db.prepare("SELECT record FROM goal_step WHERE event=?").get(b.id).record;
      assert.notEqual(aText, bText);
      db.exec("DROP TRIGGER goal_record");
      db.prepare("UPDATE goal_step SET record=CASE WHEN event=? THEN ? ELSE ? END").run(
        a.id,
        bText,
        aText,
      );
      assert.equal(dispatch(store), false);
      assert.equal(dispatch(store), false);
      assert.equal(
        db.prepare("SELECT count(*) n FROM outbox WHERE state='blocked_integrity'").get().n,
        2,
      );
    }
    assert.equal(db.prepare("SELECT count(*) n FROM visible").get().n, 0);
  });
test("AC03.2 earlier approved A cannot cross a later B in review", async (t) => {
  const { store, config } = setup(t, { ...base, result: "private_text", text: "test" });
  tick(store);
  const w = consumer(store),
    a = w.claim();
  await execute(store, w, a, { publish: () => assert.fail() });
  store.accept({ key: "b", text: "other" });
  const b = w.claim(),
    c = store.approvals.byEvent(a.id);
  assert(w.settle(b, "review", "unconfirmed", () => {}));
  assert.equal(
    store.write(() =>
      store.approvals.decision(c.id, {
        key: "a",
        revision: c.revision,
        digest: c.digest,
        action: "approve",
      }),
    ).state,
    "approved",
  );
  assert.equal(await compete(config, "contend"), true);
  assert.equal(store.approvals.byEvent(a.id).status, "ready");
});
