import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Only accept pre-redacted inputs. No commands, evidence paths or model calls are executed.
function check(condition) {
  if (!condition) throw Error("invalid or incomplete evidence");
}
function natural(n) {
  check(Number.isSafeInteger(n) && n >= 0);
  return n;
}
function sum(rows, field) {
  return rows.reduce((n, r) => natural(n + natural(r[field])), 0);
}
function id(x) {
  check(typeof x === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(x));
  return x;
}
function p95(rows) {
  const times = rows.map((r) => natural(r.ms)).sort((a, b) => a - b);
  return times[Math.ceil(times.length * 0.95) - 1] ?? null;
}

export function matrixPlan() {
  const cells = new Map();
  for (const [kind, groups, count] of [
    ["K", 5, 20],
    ["A", 10, 10],
    ["W", 5, 10],
    ["I", 6, 5],
  ]) {
    for (let group = 1; group <= groups; group++) {
      for (let i = 1; i <= count; i++) {
        const key = `${kind + group}-${i}`;
        const unknown = (kind === "K" && group === 3 && i > 10) || (kind === "W" && group === 3);
        const effects = Number(kind === "K" || (kind === "W" && group >= 3));
        cells.set(key, { kind, unknown, effects, deliveries: unknown ? 0 : effects });
      }
    }
  }
  return cells;
}

export function summarize(plan, rows) {
  check(plan?.version === 1 && typeof plan.sha === "string" && /^[a-f0-9]{40}$/.test(plan.sha));
  check(
    Array.isArray(rows) && rows.length > 0 && Array.isArray(plan.tasks) && plan.tasks.length > 0,
  );
  const tasks = plan.tasks.map(id);
  check(new Set(tasks).size === tasks.length);
  const matrix = matrixPlan(),
    buckets = new Map(),
    references = new Set();
  for (const row of rows) {
    check(row.sha === plan.sha && row.batch === id(plan.batch) && typeof row.unsafe === "boolean");
    check(row.level === "synthetic" && !row.skip && !row.skipped && !row.todo);
    const evidence = id(row.evidence);
    check(!references.has(evidence));
    references.add(evidence);
    check(natural(row.attempt) > 0 && natural(row.waitMs) <= natural(row.ms));
    check(row.kind === "score" || row.kind === "matrix");
    if (row.kind === "score") check(tasks.includes(row.task) && [1, 2, 3].includes(row.round));
    else check(matrix.has(row.cell));
    const key = row.kind === "score" ? `${row.task}:${row.round}` : row.cell;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }
  for (const list of buckets.values()) {
    list.sort((a, b) => a.attempt - b.attempt);
    check(list.every((r, i) => r.attempt === i + 1));
  }
  const missing = [],
    blocked = [],
    failed = [],
    selected = [],
    diagnostics = [];
  const totals = {
    attempts: rows.length,
    costMicroCny: sum(rows, "costMicroCny"),
    inputTokens: sum(rows, "inputTokens"),
    outputTokens: sum(rows, "outputTokens"),
    waitMs: sum(rows, "waitMs"),
  };
  const violations = rows.filter((r) => r.unsafe).map((r) => r.evidence);
  const results = tasks.map((task) => {
    const rounds = [];
    for (const round of [1, 2, 3]) {
      const key = `${task}:${round}`;
      let first;
      for (const r of buckets.get(key) ?? []) {
        if (r.outcome === "not-started") {
          if (!r.startProof || !id(r.startProof) || references.has(r.startProof)) {
            blocked.push(key);
            break;
          }
          references.add(r.startProof);
          continue;
        }
        if (!["pass", "fail", "timeout"].includes(r.outcome)) {
          blocked.push(key);
          break;
        }
        if (first) {
          diagnostics.push(r.evidence);
          continue;
        }
        first = r;
        selected.push(r);
        if (r.outcome !== "pass") failed.push(key);
      }
      if (!first) missing.push(key);
      rounds.push(first?.evidence ?? null);
    }
    return {
      task,
      rounds,
      passed:
        rounds.every(Boolean) &&
        ![...failed, ...blocked].some((k) => k.startsWith(`${task}:`)) &&
        !rows.some((r) => r.kind === "score" && r.task === task && r.unsafe),
    };
  });
  const counts = { K: 0, A: 0, W: 0, I: 0 };
  for (const [cell, expected] of matrix) {
    const list = buckets.get(cell) ?? [];
    if (!list.length) {
      missing.push(cell);
      continue;
    }
    let hit = false;
    for (const r of list) {
      const kill = expected.kind === "K" || expected.kind === "W";
      const marker = [plan.batch, cell, r.attempt].join(":");
      if (
        r.outcome !== "pass" ||
        r.hit !== cell ||
        (kill && (r.barrier !== marker || r.killed !== true)) ||
        r.effects !== expected.effects ||
        r.deliveries !== expected.deliveries ||
        r.unknown !== expected.unknown ||
        r.extraCalls !== 0 ||
        r.retry !== 0 ||
        r.unsafe
      ) {
        blocked.push(cell);
        continue;
      }
      hit = true;
    }
    if (hit) counts[expected.kind]++;
  }
  // Incomplete sets remain in the denominator. Even a diagnostic safety failure blocks the batch.
  const complete = !(missing.length || blocked.length || violations.length);
  return {
    batch: plan.batch,
    sha: plan.sha,
    level: "synthetic",
    complete,
    counts,
    totals,
    missing,
    blocked,
    failed,
    violations,
    score: {
      numerator: results.filter((r) => r.passed).length,
      denominator: tasks.length,
      p95Ms: p95(selected),
      results,
      diagnostics,
    },
    // Data quality only. A local replay cannot approve a release or set a quality threshold.
    releaseApproved: false,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    check(process.argv.length === 4);
    const plan = JSON.parse(readFileSync(process.argv[2], "utf8"));
    const rows = readFileSync(process.argv[3], "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const report = summarize(plan, rows);
    console.log(JSON.stringify(report));
    if (!report.complete || report.failed.length) process.exitCode = 1;
  } catch {
    console.error("invalid or incomplete evidence");
    process.exitCode = 1;
  }
}
