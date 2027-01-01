import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { existsSync } from "node:fs";
import { proposal } from "../../../tests/app/private.mjs";

const post = async (port, signal) => {
  const r = await fetch(`http://127.0.0.1:${port}/v1/traces`, {
    method: "POST",
    signal,
    redirect: "error",
    body: JSON.stringify({ resourceSpans: [] }),
  });
  return r.status === 200 && (await r.text()) === "{}";
};
test("V02 synthetic loopback OTLP transport aborts stalled send and rejects late success", async (t) => {
  let requests = 0;
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    assert.equal(data, '{"resourceSpans":[]}');
    if (++requests === 1) res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = server.address().port;
  assert.ok(await post(port, AbortSignal.timeout(3000)));
  const start = performance.now();
  await assert.rejects(post(port, AbortSignal.timeout(3000)), { name: "TimeoutError" });
  assert.ok(performance.now() - start >= 2990);
  assert.equal(requests, 2);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await assert.rejects(post(port, AbortSignal.timeout(3000)));
});

test("V02 private audit snapshot cannot survive revocation or failed required audit", (t) => {
  const { store, connect, db, card, decide, invoke, artifact } = proposal(t, "never-export-this");
  const other = connect();
  const prepare = () =>
    store.write(() => {
      const generation = db.prepare("SELECT authority FROM installation").get().authority;
      const record = store.approvals.byEvent(card.event);
      const data = JSON.stringify({ state: record.state === "pending" ? "pending" : "other" });
      return () =>
        store.write(() => {
          if (
            !store.authorized() ||
            db.prepare("SELECT authority FROM installation").get().authority !== generation
          )
            return null;
          store.approvals.audit(card.event, null, "user", "audit_export");
          return data;
        });
    });
  assert.equal(prepare()(), '{"state":"pending"}');
  db.exec(
    "CREATE TRIGGER stop_export BEFORE INSERT ON audit WHEN NEW.kind IN ('audit_export','claimed') BEGIN SELECT RAISE(IGNORE); END",
  );
  assert.throws(prepare(), /audit failure/);
  assert.equal(decide().state, "approved");
  assert.throws(() => invoke(), /audit failure/);
  assert.equal(existsSync(artifact), false);
  db.exec("DROP TRIGGER stop_export");
  const read = prepare();
  other.db.exec("UPDATE binding SET enabled=0; UPDATE binding SET enabled=1");
  assert.equal(read(), null);
  assert.equal(existsSync(artifact), false);
});
import { telemetry } from "../../../dist/apps/server/src/telemetry.js";
import { setImmediate as flush } from "node:timers/promises";
test("V02 refuses late success, requires probe and sends only allowlisted fields", async () => {
  for (const ms of [2999, 3000, 3001]) {
    let now = 0;
    const wire = [];
    const t = telemetry(
      async (body) => {
        wire.push(body);
        now += ms;
        return true;
      },
      () => now,
    );
    t.record("secret", "sentinel", "run", true, 1);
    await flush();
    assert.equal(t.state().open, ms >= 3000);
    assert.doesNotMatch(wire[0], /secret|sentinel/);
    assert.equal(JSON.parse(wire[0]).resourceSpans[0].scopeSpans[0].spans[0].name, "run");
    t.close();
  }
  let healthy = false;
  const t = telemetry(async () => healthy);
  t.record("a", "b", "audit", false, 1);
  await flush();
  assert.equal(t.state().open, true);
  healthy = true;
  t.record("a", "b", "run", true, 1);
  assert.equal(t.state().dropped, 2);
  assert.equal(await t.probe(), true);
  assert.equal(t.state().open, false);
  t.close();
});
