import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { crash } from "./crash.mjs";
import { openControl } from "../../dist/apps/server/src/control.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { dispatch, enqueue } from "../../dist/packages/worker/src/outbox.js";

for (const stage of ["outbox-rollback", "queued", "visible-rollback", "visible"])
  test(`AC04.1 delivery crash at ${stage}`, async (t) => {
    const { config, connections } = fixture(t);
    const s = openControl(config);
    connections.add(s.db);
    const message = { key: "a", text: "hello" };
    const { id } = s.accept(message);
    const result = await crash(config, stage, 100, "./delivery-child.mjs");
    assert.deepEqual(result, { id, calls: 1 });
    const w = consumer(s, () => 15100);
    const retry = w.claim();
    if (stage === "outbox-rollback") {
      assert.equal(s.db.prepare("SELECT count(*) n FROM outbox").get().n, 0);
      await execute(s, w, retry, {
        respond: () => assert.fail("unexpected model request"),
        publish: (text) => enqueue(s, retry, text),
      });
    } else assert.equal(retry, null);
    assert.equal(s.read()[0].answer, stage === "visible" ? "answer" : null);
    assert.equal(dispatch(s), stage !== "visible");
    assert.equal(dispatch(s), false);
    assert.equal(s.read()[0].answer, "answer");
    assert.deepEqual(s.accept(message), { kind: "duplicate", id, state: "delivered" });
    assert.equal(s.read(id)[0].state, "delivered");
    for (const table of ["visible", "outbox", "attempt"])
      assert.equal(s.db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 1);
    assert.deepEqual(
      s.db
        .prepare("SELECT state FROM delivery ORDER BY attempt")
        .all()
        .map((r) => r.state),
      stage === "visible-rollback" ? ["interrupted", "delivered"] : ["delivered"],
    );
  });
test("AC02.2 ordered local retry, revocation and bounded failure", async (t) => {
  const { config, connections } = fixture(t);
  const s = openControl(config);
  connections.add(s.db);
  const w = consumer(s);
  for (const key of ["one", "two", "three"]) {
    s.accept({ key, text: key });
    const job = w.claim();
    await execute(s, w, job, { publish: (text) => enqueue(s, job, text) });
  }
  const fail = () => {
    throw Error("lost");
  };
  assert.equal(dispatch(s, fail), false);
  assert.deepEqual(
    s.read().map((r) => r.state),
    ["awaiting", "awaiting", "awaiting"],
  );
  assert.equal(dispatch(s), true);
  assert.equal(s.read()[0].answer, "[local 1] one");
  for (let i = 0; i < 3; i++) assert.equal(dispatch(s, fail), false);
  assert.equal(s.read()[1].error, "delivery_failed");
  s.db.exec("UPDATE binding SET enabled=0");
  assert.equal(dispatch(s), false);
  assert.equal(s.read(), null);
  assert.equal(s.db.prepare("SELECT count(*) n FROM visible").get().n, 1);
  assert.equal(s.db.prepare("SELECT count(*) n FROM delivery").get().n, 5);
});
