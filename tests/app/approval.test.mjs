import assert from "node:assert/strict";
import test from "node:test";
import {
  originalText,
  visibleText,
  singleCall,
  snapshot,
  toolName,
  decide,
  deadline,
  recovery,
} from "../../dist/packages/core/src/approval.js";
test("AC01.2 P2 strict original bytes and explicit decisions", () => {
  for (const text of [42, true, null, "", "a\0", "\ud800"])
    assert.throws(() => originalText({ text }));
  assert.throws(() => originalText({ text: "a", path: "a" }));
  for (const text of ["42", "true", "null", "\r\n ", "é", "e\u0301", "\u200b🟠"])
    assert.equal(JSON.parse(visibleText(originalText({ text }))), text);
  const i = {
    id: "i",
    effectKey: "e",
    session: "s",
    event: "a",
    submission: 1,
    task: 2,
    assistant: 3,
    call: "c",
    principal: "u",
    dot: "d",
    chat: "b",
    authority: 1,
    target: "f",
    created: 1,
    expires: 2,
  };
  assert.equal(
    snapshot(i, "汉"),
    '["private-text-v1","i","e","s","a","1","2","3","c","u","d","b",1,"save_private_text",1,"L1","private","f","create","汉",3,1,2]',
  );
  assert.equal(deadline(10, 0), 600010);
  assert.equal(deadline(1799999, 0), 1800000);
  assert.equal(decide("pending", "approve"), "approved");
  assert.equal(decide("approved", "revoke"), "revoked");
  for (const state of ["denied", "expired", "revoked", "consumed"])
    assert.equal(decide(state, "approve"), null);
});
test("AC01.4 P2 reject multiple calls and mismatched sources", () => {
  const call = { id: "c", name: toolName, arguments: { text: "42" } };
  assert.equal(singleCall([call], "c", call.arguments), "42");
  for (const calls of [
    [],
    [call, call],
    [{ ...call, id: "b" }],
    [{ ...call, name: "other" }],
    [{ ...call, arguments: { text: 42 } }],
  ])
    assert.throws(() => singleCall(calls, "c", call.arguments));
});
test("AC02.2 P2 replay capabilities", () => {
  assert.equal(recovery("L0", ""), "read");
  assert.equal(recovery("unknown", "ready"), "block");
  for (const level of ["L1", "L2", "L3"]) {
    assert.equal(recovery(level, "confirmed"), "reuse");
    assert.equal(recovery(level, "unknown"), level === "L3" ? "freeze" : "query");
    assert.equal(recovery(level, "ready"), level === "L1" ? "check" : "block");
  }
});
test("AC03.1 P2 UTF-8 byte boundaries", () => {
  const base = "汉".repeat(21845);
  assert.equal(originalText({ text: base }), base);
  assert.equal(originalText({ text: `${base}\n` }), `${base}\n`);
  assert.throws(() => originalText({ text: `${base}\r\n` }));
});
