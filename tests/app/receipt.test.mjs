import test from "node:test";
import assert from "node:assert/strict";
import { conclusion, deliveryRecovery } from "../../dist/packages/core/src/receipt.js";
test("AC02.2 P2 only a definitive exclusion closes unknown without effect", () => {
  const exclusion = { kind: "excluded", final: true, key: "k", digest: "d" };
  assert.equal(conclusion("k", "d", exclusion), "not_applied");
  for (const proof of [
    { kind: "missing" },
    { kind: "unavailable" },
    { ...exclusion, final: false },
    { ...exclusion, key: "other" },
    { ...exclusion, digest: "other" },
  ])
    assert.equal(conclusion("k", "d", proof), "unknown");
});
test("AC02.3 P2 simulated lost external acknowledgements never trigger a blind resend", () => {
  const key = JSON.stringify(["binding", "target", "event"]),
    digest = "d";
  for (const dedup of [false, true]) {
    const sent = [],
      audit = [];
    function send() {
      sent.push(key);
      throw Error("lost response");
    }
    assert.throws(send);
    for (const proof of [
      { kind: "unavailable" },
      { kind: "missing" },
      { kind: "receipt", key: "wrong", digest },
      { kind: "receipt", key, digest },
    ]) {
      const state = deliveryRecovery(key, digest, proof, dedup);
      audit.push(state);
      if (state === "retry_same_key") send();
    }
    assert.deepEqual(audit, ["unknown", "unknown", "unknown", "delivered"]);
    assert.deepEqual(sent, [key]);
    assert.equal(
      deliveryRecovery(key, digest, { kind: "excluded", key, digest, final: true }, dedup),
      dedup ? "retry_same_key" : "unknown",
    );
  }
});
