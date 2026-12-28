import test from "node:test";
import assert from "node:assert/strict";
import { fixture, request, restoreSchema6 } from "./fixture.mjs";
import { createApi } from "../../dist/apps/server/src/api.js";
import { openControl } from "../../dist/apps/server/src/control.js";
import { command, tick, getGoal } from "../../dist/packages/worker/src/goals.js";
import { parseGoal } from "../../dist/packages/core/src/goal.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
const base = { key: "check", objective: "sample", count: 1, result: "record" };
test("AC01.1 P3 HTTP create is scoped, strict and idempotent", async (t) => {
  const { config, connections } = fixture(t);
  const { app, control } = createApi(config, () => {});
  connections.add(control.db);
  const send = (b, credentials = config) => request(app, credentials, b, "/goals");
  const [x, y] = await Promise.all([send(base), send(base)]);
  assert.deepEqual([x.status, y.status].sort(), [200, 202]);
  assert.equal((await x.json()).id, (await y.json()).id);
  assert.equal((await send({ ...base, state: "running" })).status, 400);
  assert.equal((await send({ ...base, result: "private_text", text: "x" })).status, 400);
  assert.equal((await send({ ...base, objective: "other" })).status, 409);
  assert.equal((await send(base, { token: "wrong" })).status, 401);
  assert.equal(control.db.prepare("SELECT count(*) n FROM goal").get().n, 1);
});
test("AC01.2 P3 timer survives restart and pause before first claim", (t) => {
  const { config, connections } = fixture(t);
  const s = openControl(config);
  const id = command(
    s,
    parseGoal(JSON.stringify({ ...base, firstDueAt: 1000 }), false),
    undefined,
    100,
  ).id;
  assert.equal(tick(s, 999), 0);
  s.db.close();
  const a = openControl(config),
    b = openControl(config);
  connections.add(a.db);
  connections.add(b.db);
  assert.equal(tick(a, 1000), 1);
  assert.equal(tick(b, 1000), 0);
  const step = a.db.prepare("SELECT * FROM goal_step").get();
  for (const [action, time] of [
    ["pause", 1010],
    ["resume", 1020],
  ]) {
    const body = { key: action, action, revision: getGoal(a.db, id).revision };
    assert.equal(command(a, body, id, time).status, 202);
    assert.equal(command(b, body, id, time).status, 200);
    if (action === "pause") assert.equal(consumer(a, () => time).claim(), null);
    assert.equal(tick(a, time), 0);
    assert.equal(getGoal(a.db, id).runs, 0);
  }
  const w = consumer(a, () => 1020);
  const job = w.claim();
  assert.equal(job.id, step.event);
  assert.equal(job.goal.deadline, step.deadline);
  assert.equal(getGoal(b.db, id).runs, 1);
  assert.equal(consumer(b, () => 1020).claim(), null);
  assert.deepEqual(a.read(), []);
});
test("AC04.1 P3 v6 migration failure rolls back and preserves messages", (t) => {
  const { config, connections } = fixture(t);
  const s = openControl(config);
  connections.add(s.db);
  const id = s.accept({ key: "old", text: "test" }).id;
  restoreSchema6(s.db);
  s.db.exec("CREATE TABLE goal_step(c)");
  assert.throws(() => openControl(config));
  assert.equal(s.db.prepare("PRAGMA user_version").get().user_version, 6);
  s.db.exec("DROP TABLE goal_step");
  const other = openControl(config);
  connections.add(other.db);
  assert.equal(other.read()[0].id, id);
});
test("AC02.2 invalid extra period cannot consume an exhausted run budget", (t) => {
  const { config, connections } = fixture(t);
  const s = openControl(config);
  connections.add(s.db);
  const id = command(s, parseGoal(JSON.stringify({ ...base, maxRuns: 1 }), false)).id;
  s.db.exec("UPDATE goal SET runs=1");
  assert.equal(tick(s), 0);
  assert.equal(getGoal(s.db, id).reason, "runs");
  assert.equal(consumer(s).claim(), null);
});
test("AC02.3 invalid or stale commands cannot reopen a terminal goal", async (t) => {
  const { config, connections } = fixture(t);
  const { app, control } = createApi(config, () => {});
  connections.add(control.db);
  const g = await (await request(app, config, base, "/goals")).json();
  const send = (body) => request(app, config, body, `/goals/${g.id}/actions`);
  assert.equal((await send({ key: "set", revision: 1, action: "waiting_input" })).status, 400);
  const stop = { key: "end", revision: 1, action: "cancel" };
  assert.equal((await send(stop)).status, 202);
  assert.equal((await send(stop)).status, 200);
  assert.equal((await send({ ...stop, key: "retry" })).status, 409);
  assert.equal((await send({ key: "other", revision: 2, action: "resume" })).status, 409);
  assert.equal(tick(control), 0);
  assert.equal(control.db.prepare("SELECT count(*) n FROM event").get().n, 0);
});
