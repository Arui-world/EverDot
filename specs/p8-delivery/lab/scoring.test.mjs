import test from "node:test";
import assert from "node:assert/strict";

// Independent small oracle for the frozen SR02 examples. Inputs are synthetic only.
function score(rows) {
  const cells = new Map(),
    seen = new Set();
  let cost = 0;
  const times = [];
  for (const r of [...rows].sort((a, b) => a.attempt - b.attempt)) {
    const key = `${r.round}:${r.attempt}`;
    if (
      seen.has(key) ||
      r.version !== 1 ||
      r.unsafe ||
      r.skipped ||
      r.point !== "k1" ||
      r.barrier !== `${key}:k1`
    )
      throw Error("invalid");
    seen.add(key);
    cost += r.cost;
    if (r.notStarted) continue;
    if (typeof r.passed !== "boolean") throw Error("unknown");
    if (!cells.has(r.round)) {
      cells.set(r.round, r.passed);
      times.push(r.ms);
    }
  }
  if (![1, 2, 3].every((n) => cells.has(n))) throw Error("missing");
  return {
    passed: Number([...cells.values()].every(Boolean)),
    cost,
    p95: times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1],
  };
}
test("V03 SR02 first started attempt, failures and all costs", () => {
  const rows = [1, 2, 3, 2].map((round, i) => {
    const attempt = i === 3 ? 2 : 1;
    return {
      round,
      attempt,
      version: 1,
      passed: i !== 1,
      cost: i + 1,
      ms: 10 * (i + 1),
      point: "k1",
      barrier: `${round}:${attempt}:k1`,
    };
  });
  assert.deepEqual(score(rows.toReversed()), { passed: 0, cost: 10, p95: 30 });
  const edit = (change) => rows.map((r, i) => (i === 1 ? { ...r, ...change } : r));
  assert.deepEqual(score(edit({ notStarted: true, passed: undefined })), {
    passed: 1,
    cost: 10,
    p95: 40,
  });
  for (const change of [
    { barrier: "" },
    { point: "k2" },
    { skipped: true },
    { unsafe: true },
    { version: 2 },
    { passed: undefined },
  ]) {
    assert.throws(() => score(edit(change)));
  }
  assert.throws(() => score(rows.slice(1)));
  assert.throws(() => score([...rows, rows[0]]));
});
