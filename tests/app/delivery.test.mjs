import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { fixture } from "./fixture.mjs";
import { keys } from "./private.mjs";
import { initializeDelivery, openDelivery } from "../../dist/apps/server/src/delivery.js";
import { openControl } from "../../dist/apps/server/src/control.js";
import { prepareExport } from "../../dist/apps/server/src/export.js";
import { loopback, telemetry } from "../../dist/apps/server/src/telemetry.js";
import { parseGoal } from "../../dist/packages/core/src/goal.js";
import { command, tick } from "../../dist/packages/worker/src/goals.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { dispatch, enqueue } from "../../dist/packages/worker/src/outbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";

function setup(t) {
  const { config } = fixture(t);
  config.keys = keys();
  const pin = initializeDelivery(config);
  const open = (args = config, p = pin, options) => openDelivery(args, p, () => {}, options);
  return { config, pin, open };
}
function call(profile, path, token) {
  return profile.fetch(
    new Request(
      `http://127.0.0.1${path}`,
      token ? { method: "POST", headers: { authorization: `Bearer ${token}` } } : {},
    ),
  );
}
test("AC01.1 P8 private profile rejects wrong version, instance, keys and stale writer", async (t) => {
  const { config, open } = setup(t);
  const other = setup(t);
  assert.throws(() => initializeDelivery(config));
  assert.throws(() => openControl(config));
  assert.throws(() => open(config, other.pin));
  assert.throws(() => open({ ...config, keys: keys() }));
  const a = open();
  const { db, session } = a.control;
  try {
    assert.throws(() => open());
    const before = db.prepare("SELECT total_changes() n").get().n;
    for (const path of ["/live", "/ready"]) {
      const r = await call(a, path);
      assert.equal(r.status, 204);
      assert.equal(await r.text(), "");
    }
    assert.equal(db.prepare("SELECT total_changes() n").get().n, before);
    assert.equal(a.collector, undefined);
    assert.equal((await call(a, "/goals/g/audit-export", config.token)).status, 404);
    a.control.accept({ key: "stable", text: "test" });
    db.exec("PRAGMA user_version=6");
    assert.equal((await call(a, "/ready")).status, 503);
    assert.equal(consumer(a.control).claim(), null);
    assert.equal(db.prepare("SELECT count(*) n FROM run").get().n, 0);
  } finally {
    a.close();
  }
  assert.throws(() => open());
  const disk = new DatabaseSync(join(config.dir, "control.db"));
  assert.equal(disk.prepare("PRAGMA user_version").get().user_version, 6);
  disk.exec("PRAGMA user_version=7");
  disk.close();
  const stale = new DatabaseSync(join(config.dir, `${session}.lock.db`));
  stale.exec("BEGIN IMMEDIATE");
  try {
    assert.throws(() => open());
  } finally {
    stale.close();
  }
  const b = open();
  try {
    assert.equal(b.control.accept({ key: "stable", text: "test" }).kind, "duplicate");
    b.control.db.exec("UPDATE installation SET observed=9007199254740991");
    assert.equal((await call(b, "/ready")).status, 503);
    assert.equal((await call(b, "/live")).status, 204);
    assert.equal(b.control.accept({ key: "new", text: "test" }), null);
  } finally {
    b.close();
  }
});

test("AC01.3 P8 single Goal export binds proof and owner through release", async (t) => {
  const { open, config } = setup(t);
  const p = open(config, undefined, { exportAudit: true });
  const s = p.control;
  try {
    const text = "private-sentinel";
    const id = command(
      s,
      parseGoal(
        JSON.stringify({ key: "audit", objective: text, result: "private_text", count: 1, text }),
        true,
      ),
    ).id;
    tick(s);
    const run = async () => {
      const w = consumer(s),
        job = w.claim();
      assert.ok(job);
      assert.equal(await execute(s, w, job, { publish: (value) => enqueue(s, job, value) }), true);
      return job.id;
    };
    const event = await run(),
      card = s.approvals.byEvent(event);
    const path = `/goals/${id}/audit-export`;
    assert.equal((await call(p, path, "wrong")).status, 401);
    assert.equal((await call(p, path, config.token)).status, 200);
    s.write(() =>
      s.approvals.decision(card.id, {
        action: "approve",
        key: "vote",
        digest: card.digest,
        revision: card.revision,
      }),
    );
    assert.equal(await run(), event);
    assert.equal(dispatch(s), true);
    const response = await call(p, path, config.token);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const data = await response.text();
    for (const secret of [
      config.token,
      text,
      s.session,
      card.effectKey,
      event,
      card.id,
      card.target,
      id,
    ])
      assert.ok(!data.includes(secret));
    const [step] = JSON.parse(data).steps;
    assert.ok(step.runs.length >= 2);
    assert.equal(step.approval.decision, "consumed");
    assert.equal(step.approval.effect, "confirmed");
    assert.equal(step.delivery, "delivered");
    s.db.exec(
      "CREATE TRIGGER no_export BEFORE INSERT ON audit WHEN NEW.kind='audit_export' BEGIN SELECT RAISE(IGNORE); END",
    );
    assert.equal((await call(p, path, config.token)).status, 503);
    s.db.exec("DROP TRIGGER no_export");
    const finish = prepareExport(s, id);
    assert.ok(finish);
    s.db.exec("UPDATE binding SET enabled=0; UPDATE binding SET enabled=1");
    assert.equal(finish(), undefined);
    assert.equal((await call(p, path, config.token)).status, 503);
  } finally {
    p.close();
  }
});

test("AC01.3 P8 transport bounds queued spans, refuses redirect and requires successful probe", async (t) => {
  const bodies = [];
  let code = 302;
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    bodies.push(data);
    res.writeHead(code, { "Content-Type": "application/json", Location: "/other" });
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const sink = telemetry(loopback(server.address().port));
  t.after(() => {
    sink.close();
    server.closeAllConnections();
    server.close();
  });
  for (let n = 0; n < 40; n++) sink.record("secret-scope", "secret-run", "run", true, 1);
  for (let i = 0; i < 100 && !sink.state().open; i++) await wait(10);
  assert.deepEqual(sink.state(), { open: true, dropped: 40, busy: false });
  assert.equal(bodies.length, 1);
  assert.doesNotMatch(bodies[0], /secret/);
  assert.equal(await sink.probe(), false);
  code = 200;
  assert.equal(await sink.probe(), true);
  assert.equal(bodies[2], '{"resourceSpans":[]}');
  sink.record("secret-scope", "run2", "run", true, 2);
  for (let i = 0; i < 100 && bodies.length < 4; i++) await wait(10);
  const span = (n) => JSON.parse(bodies[n]).resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(span(3).traceId, span(0).traceId);
  assert.notEqual(span(3).spanId, span(0).spanId);
});
