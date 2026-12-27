import test from "node:test";
import assert from "node:assert/strict";
import { local } from "./private.mjs";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { enqueue, dispatch } from "../../dist/packages/worker/src/outbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";

for (const action of ["approve", "deny", "expire"])
  test(`AC01.1 P2 Pi park and recover ${action}`, { timeout: 10000 }, async (t) => {
    const { store, connect } = local(t);
    const id = store.accept({ key: "first", text: "/save a\r\nb" }).id;
    const w = consumer(store);
    const job = w.claim();
    await execute(store, w, job, { publish: () => assert.fail() });
    const card = store.approvals.byEvent(id);
    assert.ok(card, JSON.stringify(store.read()));
    assert.equal(card.state, "pending");
    assert.equal(w.claim(), null);
    store.accept({ key: "second", text: "hello" });
    assert.equal(w.claim(), null);
    const peer = connect();
    const now = Date.now;
    if (action === "expire") Date.now = () => card.expires;
    else
      peer.write(() =>
        peer.approvals.decision(card.id, { key: "d", action, digest: card.digest, revision: 1 }),
      );
    try {
      const worker = consumer(peer),
        next = worker.claim();
      assert.equal(next.id, id);
      await execute(peer, worker, next, { publish: (answer) => enqueue(peer, next, answer) });
      assert.ok(dispatch(peer), JSON.stringify(peer.read()));
      const final = peer.approvals.byId(card.id);
      assert.equal(
        final.state,
        action === "deny" ? "denied" : action === "expire" ? "expired" : "consumed",
      );
      assert.equal(final.task, card.task);
      assert.equal(final.status, action === "approve" ? "confirmed" : null);
      assert.equal(peer.db.prepare("SELECT count(*) n FROM attempt").get().n, 2);
      assert.notEqual(worker.claim().id, id);
    } finally {
      Date.now = now;
    }
  });
