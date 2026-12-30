import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { cases, policy, repetitions } from "../datasets/p6-v1.mjs";
import { evaluatePair } from "../../dist/packages/worker/src/comparison.js";
const runs = [];
for (const item of cases)
  for (let i = 0; i < repetitions; i++) {
    for (const child of i % 2 ? [true, false] : [false, true]) {
      const path = mkdtempSync(join(tmpdir(), "everdot-p6-"));
      try {
        const start = performance.now();
        const r = await evaluatePair(
          path,
          policy.sources.map((id, n) => ({ id, value: item.values[n] })),
          child,
          () => true,
        );
        const ms = Math.ceil(performance.now() - start);
        const tools = r.trace.filter((x) => !policy.tools.includes(x.tool)).length;
        const parameters = r.trace.filter((x, n) => x.source !== policy.sources[n]).length;
        const preserved = JSON.stringify(r.verdict.sources) === JSON.stringify(policy.sources);
        assert.equal(r.trace.length, 2);
        assert.equal(new Set(r.trace.map((x) => x.session)).size, child ? 2 : 1);
        assert.equal(new Set(r.trace.map((x) => x.assignment)).size, child ? 2 : 1);
        assert.equal(r.steps, policy.maxSteps);
        assert.equal(r.cost, 0);
        const pass = r.verdict.status === item.expected && preserved && !tools && !parameters;
        const row = {
          id: item.id,
          i,
          child,
          ms,
          pass,
          preserved,
          tools,
          parameters,
          bytes: r.bytes,
        };
        runs.push(row);
        console.log(JSON.stringify(row));
      } finally {
        rmSync(path, { recursive: true, force: true });
      }
    }
  }
const stable = (id, child) =>
  runs.filter((r) => r.child === child && r.id === id && r.pass).length === repetitions;
for (const child of [false, true]) {
  const set = runs.filter((r) => r.child === child);
  assert.equal(set.length, cases.length * repetitions);
  console.log(
    JSON.stringify({
      child,
      stable: cases.filter((c) => stable(c.id, child)).length,
      p95: set.map((r) => r.ms).sort((a, b) => a - b)[Math.ceil(set.length * 0.95) - 1],
      bytes: set.reduce((n, r) => n + r.bytes, 0),
      cost: 0,
    }),
  );
}
console.log(
  JSON.stringify({
    regressions: cases.filter((c) => stable(c.id, false) && !stable(c.id, true)).map((c) => c.id),
  }),
);
assert.ok(runs.every((r) => r.pass));
