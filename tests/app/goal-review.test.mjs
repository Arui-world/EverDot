import test from "node:test";
import assert from "node:assert/strict";
import { renameSync, existsSync, truncateSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { local } from "./private.mjs";
import { request } from "./fixture.mjs";
import { createApi } from "../../dist/apps/server/src/api.js";
import { parseGoal } from "../../dist/packages/core/src/goal.js";
import { command, getGoal, tick } from "../../dist/packages/worker/src/goals.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { dispatch, enqueue } from "../../dist/packages/worker/src/outbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { openGoalStorage } from "../../dist/packages/runtime/src/goal-store.js";

function setup(t) {
  const { config, connections, store, connect } = local(t);
  const { app, control } = createApi(config, () => {});
  connections.add(control.db);
  const { db } = store,
    worker = consumer(store),
    other = connect();
  const add = (key, extra = {}) =>
    command(
      store,
      parseGoal(
        JSON.stringify({
          key,
          objective: "synthetic",
          count: 1,
          result: "record",
          ...extra,
        }),
        true,
      ),
    ).id;
  const run = async (options = {}) => {
    const job = worker.claim();
    assert.ok(job);
    await execute(store, worker, job, { publish: (text) => enqueue(store, job, text), ...options });
    return job;
  };
  const read = async (path = "/goals") => (await request(app, config, null, path)).json();
  return { store, db, worker, other, add, run, read, config };
}

for (const point of ["before", "between", "after"]) {
  test(`AC03.3 CR01 missing original Pi answer ${point} visibility`, async (t) => {
    const { store, db, add, run, read, config } = setup(t);
    const id = add("first", { count: 2, intervalMs: 1 });
    tick(store);
    const first = await run();
    await new Promise((resolve) => setTimeout(resolve, 5));
    tick(store);
    const final = await run();
    const path = join(config.dir, `${store.session}.sqlite.${first.id}`);
    const detach = () => renameSync(path, `${path}.original`);
    assert.equal((await read(`/goals/${id}`)).integrity, true);
    if (point === "before") detach();
    const sent = dispatch(store, undefined, point === "between" ? detach : undefined);
    if (point === "after") detach();
    assert.equal(sent, point === "after");
    const view = await read(`/goals/${id}`);
    assert.equal(view.integrity, false);
    assert.deepEqual(view.steps, []);
    assert.equal(view.answer, null);
    assert.deepEqual(store.read(final.id), []);
    assert.equal(view.delivery, point === "after" ? "delivered" : "blocked_integrity");
    assert.equal(db.prepare("SELECT count(*) n FROM visible").get().n, Number(point === "after"));
    assert.equal(view.attempts, point === "before" ? 0 : 1);
    assert.equal(dispatch(store), false);
    assert.equal(existsSync(path), false);
  });
}

test("AC03.3 CR01 a damaged file with unchanged identity cannot supply an answer", async (t) => {
  const { store, config, add, run, read } = setup(t);
  const id = add("a");
  tick(store);
  const job = await run();
  assert.equal(dispatch(store), true);
  assert.equal(store.read(job.id).length, 1);
  const file = join(config.dir, `${store.session}.sqlite.${job.id}`);
  const before = statSync(file, { bigint: true });
  truncateSync(file, 0);
  assert.equal(statSync(file, { bigint: true }).ino, before.ino);
  assert.equal((await read(`/goals/${id}`)).integrity, false);
  assert.deepEqual(store.read(job.id), []);
  assert.equal(statSync(file).size, 0);
});

for (const point of ["reserved", "armed"]) {
  test(`AC03.2 CR02 sustained withdrawal at ${point} records non-admission`, async (t) => {
    const { store, db, worker, other, add, run } = setup(t);
    const id = add("a");
    tick(store);
    let hits = 0,
      calls = 0;
    try {
      await run({
        checkpoint(name) {
          if (name === "received") calls++;
          if (name === point) {
            hits++;
            other.db.exec("UPDATE binding SET enabled=0");
          }
        },
      });
    } catch (error) {
      assert.match(error.message, /closed|writer lost|claim/);
    }
    assert.equal(hits, 1);
    assert.equal(calls, 0);
    assert.equal(getGoal(db, id).reason, "authority");
    other.db.exec("UPDATE binding SET enabled=1; UPDATE inbox SET expires=0");
    const next = store.accept({ key: "b", text: "next" });
    const claimed = worker.claim();
    assert.equal(db.prepare("SELECT state FROM goal_request").get().state, "void");
    assert.equal(getGoal(db, id).reserved, 0);
    assert.equal(claimed?.id, next.id);
  });
}

for (const mode of ["conflict", "pause", "retry"]) {
  test(`AC03.2 CR03 settlement ${mode} retains the correct queue barrier`, async (t) => {
    const { store, db, worker, other, add, run } = setup(t);
    const id = add("a");
    tick(store);
    let hits = 0;
    const attempt = run({
      barrier: async (point) => {
        if (point !== "settled") return;
        hits++;
        if (mode === "conflict") other.db.exec("UPDATE goal_request SET receipt='inconsistent'");
        if (mode === "pause")
          assert.equal(
            command(other, { key: "stop", action: "pause", revision: getGoal(db, id).revision }, id)
              .state,
            "paused",
          );
        if (mode === "retry")
          other.db.exec(
            "CREATE TRIGGER fail_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT,'disk failure'); END",
          );
      },
    });
    if (mode === "retry") await assert.rejects(attempt, /disk failure/);
    else await attempt;
    assert.equal(hits, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM outbox").get().n, 0);
    assert.equal(db.prepare("SELECT record FROM goal_step").get().record, null);
    assert.equal(
      db.prepare("SELECT state FROM event").get().state,
      mode === "conflict" ? "review" : mode === "pause" ? "pending" : "claimed",
    );
    if (mode === "retry") {
      other.db.exec("DROP TRIGGER fail_outbox; UPDATE inbox SET expires=0");
      await run();
      assert.equal(dispatch(store), true);
      assert.equal(db.prepare("SELECT count(*) n FROM goal_request").get().n, 1);
      return;
    }
    assert.equal(db.prepare("SELECT owner FROM inbox").get().owner, null);
    const next = store.accept({ key: "b", text: "next" });
    if (mode === "pause") assert.equal(worker.claim().id, next.id);
    else {
      tick(other, db.prepare("SELECT deadline FROM goal_step").get().deadline);
      assert.equal(consumer(other).claim(), null);
      assert.equal(
        db.prepare("SELECT state FROM event ORDER BY seq LIMIT 1").get().state,
        "review",
      );
    }
  });
}

test("AC04.1 CR04 registered file with unrelated data is not initialized", async (t) => {
  const { config } = setup(t);
  const path = join(config.dir, "original.sqlite");
  const mapping = { phase: "allocated", root: null, fileId: null, marker: "test" };
  await assert.rejects(
    openGoalStorage(path, mapping, (id) => {
      mapping.phase = "initializing";
      mapping.fileId = id;
      throw Error("interrupted");
    }),
    /interrupted/,
  );
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE unrelated(id INTEGER); INSERT INTO unrelated VALUES(7)");
  db.close();
  await assert.rejects(
    openGoalStorage(path, mapping, () => assert.fail()),
    /incompatible session/,
  );
  const check = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(check.prepare("SELECT count(*) n FROM sqlite_schema").get().n, 1);
    assert.equal(check.prepare("SELECT id FROM unrelated").get().id, 7);
  } finally {
    check.close();
  }
});

test("AC04.1 CR04 incompatible initialization freezes the original event before submission", async (t) => {
  const { config, store, add, run, db } = setup(t);
  add("a");
  tick(store);
  const event = db.prepare("SELECT event FROM goal_step").get().event;
  const path = join(config.dir, `${store.session}.sqlite.${event}`);
  let registered = 0;
  await run({
    checkpoint(point) {
      if (point !== "registered") return;
      const file = new DatabaseSync(path);
      try {
        file.exec("CREATE TABLE unrelated(id INTEGER)");
      } finally {
        file.close();
      }
      registered++;
    },
  });
  assert.equal(registered, 1);
  assert.equal(db.prepare("SELECT state FROM event").get().state, "review");
  assert.equal(db.prepare("SELECT phase FROM goal_step").get().phase, "initializing");
  assert.equal(db.prepare("SELECT count(*) AS n FROM attempt").get().n, 0);
  assert.equal(db.prepare("SELECT submission FROM event").get().submission, null);
});

for (const n of [100, 101, 205]) {
  test(`AC01.2 CR05 one scan admits all ${n} due goals`, (t) => {
    const { store, other, db, add } = setup(t);
    const at = Date.now() + 60000;
    for (let i = 0; i < n; i++) add(`key${i}`, { firstDueAt: at });
    assert.equal(tick(store, at - 1), 0);
    assert.equal(tick(store, at), n);
    assert.equal(tick(other, at), 0);
    assert.equal(
      db
        .prepare(
          "SELECT count(distinct goal) n FROM goal_step JOIN event ON event.id=goal_step.event WHERE created=? AND deadline=?",
        )
        .get(at, at + 1800000).n,
      n,
    );
  });
}

test("AC02.3 CR06 Presence follows claim eligibility for both queues", async (t) => {
  const { store, worker, add, run, read } = setup(t);
  add("a", { result: "private_text", text: "test" });
  tick(store);
  const job = await run();
  const card = store.approvals.byEvent(job.id);
  store.accept({ key: "b", text: "/save sample" });
  await run();
  assert.equal(worker.claim(), null);
  assert.equal((await read()).presence, "waiting");
  store.write(() =>
    store.approvals.decision(card.id, {
      key: "ok",
      revision: card.revision,
      action: "approve",
      digest: card.digest,
    }),
  );
  assert.equal((await read()).presence, "queued");
  assert.equal(worker.claim().id, job.id);
});
