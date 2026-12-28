import test from "node:test";
import assert from "node:assert/strict";
import {
  parseGoal,
  parseAction,
  canAct,
  states,
  budget,
  costCeiling,
  addTime,
  answerFor,
  contextFor,
} from "../../dist/packages/core/src/goal.js";
const value = { key: "x", objective: "record", count: 1, result: "record" };
test("AC01.1 Goal rejects malformed and privileged inputs", () => {
  const parse = (v, write = false) => parseGoal(JSON.stringify({ ...value, ...v }), write);
  for (const extra of [
    { state: "ready" },
    { actor: "x" },
    { count: "1" },
    { count: 0 },
    { count: 11, intervalMs: 1 },
    { count: 2 },
    { intervalMs: 0 },
    { confirmBetween: true },
    { text: "x" },
    { result: "private_text", text: "x" },
    { maxRuns: 10001 },
    { maxCostMicroCny: -1 },
    { firstDueAt: null },
    { objective: " " },
    { device: true },
  ])
    assert.equal(parse(extra), null);
  assert.equal(parseGoal(JSON.stringify(value).replace("{", '{"key":"x",'), false), null);
  assert.equal(parse({}).maxRuns, 10);
  assert.equal(parse({ result: "private_text", text: "hello" }, true).text, "hello");
  assert.equal(parseAction('{"action":"pause","revision":1,"key":"x","state":"paused"}'), null);
});
test("AC02.3 nine states have explicit command sets", () => {
  assert.equal(Object.keys(states).length, 9);
  assert.equal(new Set(Object.values(states)).size, 5);
  for (const state of Object.keys(states)) {
    const expected =
      {
        ready: ["pause", "cancel"],
        running: ["pause", "cancel"],
        waiting_input: ["pause", "cancel", "confirm"],
        waiting_approval: ["pause", "cancel"],
        paused: ["resume", "cancel"],
      }[state] ?? [];
    assert.deepEqual(
      ["pause", "resume", "cancel", "confirm", "waiting_input"].filter((a) => canAct(state, a)),
      expected,
    );
  }
});
test("AC02.2 five limits include the last legal unit, never overflow", () => {
  for (const limit of [1, 10, 12, 1800000, 999]) {
    assert.equal(budget(limit, limit - 1, 1).remaining, 0);
    assert.throws(() => budget(limit, limit, 1));
    assert.throws(() => budget(limit, -1));
  }
  assert.equal(costCeiling(3, 7, 10), 3);
  assert.equal(costCeiling(10, 7, 10), 7);
  assert.equal(costCeiling(Number.MAX_SAFE_INTEGER, 10, 10), Number.MAX_SAFE_INTEGER);
  assert.equal(costCeiling(Number.MAX_SAFE_INTEGER, 10, 9), null);
  assert.equal(costCeiling(1, 0, 0), null);
  assert.equal(budget(0, 0).remaining, 0);
  assert.throws(() => budget(0, 0, 1));
  assert.equal(addTime(Number.MAX_SAFE_INTEGER - 1, 1), Number.MAX_SAFE_INTEGER);
  assert.equal(addTime(Number.MAX_SAFE_INTEGER, 1), null);
});
test("AC03.3 exact input and previous evidence bind every record", () => {
  const p = { id: "x", spec: value, ordinal: 1, previous: null, confirmation: null };
  assert.notEqual(contextFor(p), contextFor({ ...p, spec: { ...value, objective: "other" } }));
  assert.notEqual(answerFor(p, "digest"), answerFor({ ...p, previous: "wrong" }, "digest"));
});
