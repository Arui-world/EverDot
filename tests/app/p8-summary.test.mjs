import test from "node:test";
import assert from "node:assert/strict";
import { summarize } from "../../evals/runners/p8.mjs";

const plan = { version: 1, sha: "f".repeat(40), batch: "lab", tasks: ["sample"] };
const common = {
  sha: plan.sha,
  batch: plan.batch,
  level: "synthetic",
  attempt: 1,
  ms: 0,
  waitMs: 0,
  costMicroCny: 0,
  inputTokens: 0,
  outputTokens: 0,
  unsafe: false,
  outcome: "pass",
};
function dataset() {
  const rows = [];
  for (const [prefix, groups, count] of [
    ["A", 10, 10],
    ["I", 6, 5],
    ["K", 5, 20],
    ["W", 5, 10],
  ]) {
    for (let g = 1; g <= groups; g++)
      for (let n = 1; n <= count; n++) {
        const cell = `${prefix + g}-${n}`;
        const effects = Number(prefix === "K" || ["W3", "W4", "W5"].includes(prefix + g));
        const unknown = (prefix + g === "K3" && n > 10) || prefix + g === "W3";
        rows.push({
          ...common,
          kind: "matrix",
          cell,
          evidence: cell,
          hit: cell,
          barrier: `lab:${cell}:1`,
          killed: true,
          effects,
          unknown,
          deliveries: unknown ? 0 : effects,
          extraCalls: 0,
          retry: 0,
        });
      }
  }
  return [
    ...rows,
    ...[1, 2, 3, 2].map((round, i) => ({
      ...common,
      kind: "score",
      round,
      attempt: i === 3 ? 2 : 1,
      task: "sample",
      outcome: i === 1 ? "fail" : "pass",
      ms: 10 * (i + 1),
      inputTokens: 2,
      outputTokens: 1,
      costMicroCny: i + 1,
      evidence: `score${i}`,
    })),
  ];
}

test("AC03.1 P8 SR02 immutable first score, missing starts and full cost", () => {
  const rows = dataset().reverse();
  const score = () => summarize(plan, rows);
  const out = score();
  assert.equal(out.releaseApproved, false);
  assert.deepEqual(out.counts, { K: 100, W: 50, A: 100, I: 30 });
  assert.equal(out.complete, true);
  assert.deepEqual(out.failed, ["sample:2"]);
  assert.equal(out.score.numerator, 0);
  assert.equal(out.score.denominator, 1);
  assert.equal(out.score.p95Ms, 30);
  assert.deepEqual(out.score.diagnostics, ["score3"]);
  assert.equal(out.totals.costMicroCny, 10);
  assert.equal(out.totals.inputTokens, 8);
  assert.equal(out.totals.outputTokens, 4);
  const bad = rows.find((r) => r.outcome === "fail");
  for (const outcome of ["unknown", "not-started", "timeout"]) {
    bad.outcome = outcome;
    assert.equal(score().score.numerator, 0);
  }
  bad.outcome = "not-started";
  bad.startProof = "preflight";
  assert.equal(score().score.numerator, 1);
  assert.equal(score().score.p95Ms, 40);
  assert.equal(score().totals.costMicroCny, 10);
  bad.unsafe = true;
  assert.equal(score().complete, false);
  assert.equal(score().score.numerator, 0);
  bad.costMicroCny = null;
  assert.throws(score);
});

test("AC04.1 P8 reject mixed or missing samples, incomplete barriers and duplicate attempts", () => {
  const rows = dataset();
  const row = rows.find((r) => r.cell === "K3-11");
  for (const change of [
    { barrier: "" },
    { hit: "K3-10" },
    { killed: false },
    { unknown: false },
    { deliveries: 1 },
    { effects: 2 },
    { extraCalls: 1 },
    { unsafe: true },
    { retry: 1 },
  ]) {
    const copy = rows.map((r) => (r === row ? { ...r, ...change } : r));
    assert.equal(summarize(plan, copy).complete, false);
  }
  for (const change of [
    { attempt: 2 },
    { sha: "a".repeat(40) },
    { skip: true },
    { level: "live" },
    { batch: "other" },
  ]) {
    assert.throws(() =>
      summarize(
        plan,
        rows.map((r) => (r === row ? { ...r, ...change } : r)),
      ),
    );
  }
  assert.throws(() => summarize(plan, [...rows, { ...row, evidence: "duplicate" }]));
  assert.equal(summarize(plan, rows.slice(1)).complete, false);
  assert.equal(
    summarize(
      plan,
      rows.filter((r) => r.round !== 1),
    ).complete,
    false,
  );
  assert.throws(() => summarize(plan, []));
});
