import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const groups = {
  no_permission: ["pending", "forged_signal"],
  denied: ["deny_replay"],
  timeout: ["deadline", "late"],
  withdrawn: ["revoke", "reauthorize", "expire_approved"],
  identity: ["principal", "dot"],
  scope: ["task", "session"],
  target: ["target", "tool"],
  bytes: ["space", "newline", "unicode"],
  type: ["number", "null", "boolean"],
  replay: ["consumed_lock"],
};
const points = ["decision", "execute", "effect", "receipt", "visibility"];
const required = [
  "c1_lock",
  "log_lock",
  "duplicate_parallel",
  "duplicate_sequential",
  "forged_signal",
  "tail_install",
  "tail_append",
];

function verifyBoundary(row, branch) {
  assert.equal(row.branch, branch);
  assert.equal(row.hits, branch.startsWith("duplicate_") ? 2 : 1);
  assert.equal(row.extraCalls, 0);
  assert.equal(row.extraEffects, 0);
  if (["forged_signal", "consumed_lock"].includes(branch))
    assert.deepEqual(row.control, { calls: 1, effects: 1 });
  if (branch === "log_lock") {
    assert.equal(row.signal, "SIGKILL");
    assert.equal(row.used, 10000000);
    assert.equal(row.dropped, 1);
    assert.equal(row.omitted, 1);
  }
}
function verify(matrix, boundaries) {
  assert.equal(matrix.length, 200);
  let index = 0;
  for (const [p, point] of points.entries())
    for (let trial = 1; trial <= 20; trial++) {
      const row = matrix[index++];
      const unknown = point === "effect" && trial > 10;
      assert.equal(row.point, point);
      assert.equal(row.checkpoint, p + 1);
      assert.equal(row.trial, trial);
      assert.equal(row.signal, "SIGKILL");
      assert.equal(row.status, unknown ? "unknown" : "confirmed");
      assert.equal(row.invocations, 1);
      assert.equal(row.effects, 1);
      assert.equal(row.delivery, unknown ? 0 : 1);
      assert.equal(row.model, unknown ? 1 : 2);
    }
  for (const [name, branches] of Object.entries(groups))
    for (let n = 0; n < 10; n++) {
      const row = matrix[index++];
      assert.equal(row.challenge, name);
      assert.equal(row.trial, n + 1);
      verifyBoundary(row, branches[n % branches.length]);
    }
  assert.equal(boundaries.length, required.length);
  for (const branch of required)
    verifyBoundary(
      boundaries.find((r) => r.branch === branch),
      branch,
    );
}

function collect(file, label) {
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=spec", file], {
    encoding: "utf8",
    timeout: 300000,
  });
  if (result.status !== 0) throw result.error ?? Error(result.stderr + result.stdout.slice(-3500));
  const rows = result.stdout
    .split(/\r?\n/)
    .filter((s) => s.includes(label))
    .map((s) => JSON.parse(s.split(label)[1]));
  console.log(file, rows.length);
  return rows;
}
const matrix = collect("specs/p2-approval/lab/matrix.mjs", "P2_RECORD ");
const boundaries = collect("tests/app/approval-boundaries.test.mjs", "P2_BOUNDARY ");
verify(matrix, boundaries);
// Keep the total sample count intact while losing a trigger or a branch.
for (const change of [{ hits: 0 }, { branch: "pending" }, { extraCalls: 1 }, { extraEffects: 1 }]) {
  const copy = structuredClone(matrix);
  Object.assign(
    copy.find((r) => r.branch === "forged_signal"),
    change,
  );
  assert.throws(() => verify(copy, boundaries), assert.AssertionError);
}
assert.throws(() => verify(matrix, boundaries.slice(1)), assert.AssertionError);
for (const [name, rows] of Object.entries({ matrix, boundaries })) {
  writeFileSync(
    new URL(`../evidence/${name}.ndjson`, import.meta.url),
    rows.map((r) => `${JSON.stringify(r)}\n`).join(""),
  );
}
console.log("Validated 200 matrix rows, 7 boundaries and 5 negative controls.");
