import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, parseEnv } from "node:util";
import { credentials } from "../../dist/packages/runtime/src/qwen.js";
import { cases } from "../datasets/p1-v1.mjs";
import { reserve, record } from "./budget.mjs";

function requireFact(ok) {
  if (!ok) throw Error("check_failed");
}
function verifyChain(dir, history) {
  const db = new DatabaseSync(join(dir, "control.db"), { readOnly: true });
  try {
    const rows = db
      .prepare(`SELECT e.id,e.task,e.submission,r.id AS run,o.session,r.epoch,
       a.state,o.attempts FROM event e JOIN run r ON r.event=e.id
       JOIN attempt a ON a.run=r.id JOIN outbox o ON o.event=e.id
       JOIN visible v ON v.event=e.id ORDER BY e.seq`)
      .all();
    requireFact(rows.length === history.length);
    for (const [i, row] of rows.entries()) {
      requireFact(
        row.id === history[i].id &&
          row.session === rows[0].session &&
          row.state === "returned" &&
          row.attempts === 1,
      );
    }
    for (const field of ["run", "task", "submission"]) {
      requireFact(new Set(rows.map((r) => r[field]).filter((v) => v != null)).size === rows.length);
    }
    return rows.at(-1);
  } finally {
    db.close();
  }
}
async function runTurn(config, history) {
  const child = fork(new URL("./service.mjs", import.meta.url), [], { silent: true, execArgv: [] });
  const exit = once(child, "exit");
  const timer = setTimeout(() => child.kill(), 50000);
  try {
    const ready = once(child, "message", { signal: AbortSignal.timeout(12000) });
    child.send(config);
    const [{ port }] = await Promise.race([ready, exit]);
    requireFact(Number.isInteger(port));
    async function api(id = "", body, credential = config.token) {
      const res = await fetch(`http://127.0.0.1:${port}/messages${id ? `/${id}` : ""}`, {
        method: body ? "POST" : "GET",
        redirect: "error",
        signal: AbortSignal.timeout(3000),
        headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
        body: body ? JSON.stringify(body) : undefined,
      });
      requireFact(res.status === (credential !== config.token ? 401 : body ? 202 : 200));
      return res.json();
    }
    requireFact(isDeepStrictEqual(await api(), history));
    if (history.length) {
      requireFact(isDeepStrictEqual(await api(history[0].id), history[0]));
      await api(history[0].id, undefined, "wrong");
    }
    const step = cases[config.index].turns[config.turn];
    const start = performance.now();
    const { id } = await api("", { key: `turn-${config.turn}`, text: step.input });
    while (performance.now() - start < 36000) {
      const message = await api(id);
      requireFact(!["failed", "review"].includes(message.state));
      if (message.state === "delivered") {
        const ms = Math.round(performance.now() - start);
        history.push(message);
        requireFact(isDeepStrictEqual(await api(), history));
        return { ms, pass: message.answer === step.expected, ...verifyChain(config.dir, history) };
      }
      await delay(25);
    }
    throw Error("deadline");
  } finally {
    if (child.connected) child.disconnect();
    const [code] = await exit;
    clearTimeout(timer);
    requireFact(code === 0);
  }
}

async function evaluate(root, live) {
  reserve(root);
  const results = [];
  for (const [index, sample] of cases.entries()) {
    const dir = mkdtempSync(join(tmpdir(), "everdot-p1-"));
    const token = randomBytes(32).toString("hex");
    const history = [];
    try {
      for (const turn of sample.turns.keys()) {
        const slot = `${sample.id}-${turn}`;
        const row = await runTurn({ dir, token, root, index, turn, live }, history);
        const usage = JSON.parse(readFileSync(join(root, `${slot}-usage.json`), "utf8"));
        const report = { slot, ...row, ...usage };
        record(root, `${slot}-result`, report);
        console.log(JSON.stringify({ live, ...report }));
        results.push(report);
        if (!row.pass) break;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const times = results.map((r) => r.ms).sort((a, b) => a - b);
  const passed = cases.filter((c) =>
    c.turns.every((_, i) => results.find((r) => r.slot === `${c.id}-${i}`)?.pass),
  ).length;
  const summary = {
    live,
    passed,
    total: cases.length,
    failed: cases.length - passed,
    refused: Number(results.find((r) => r.slot === "refusal-0")?.pass === true),
    requests: results.length,
    p95ms: times[Math.ceil(times.length * 0.95) - 1],
    cny: +results.reduce((n, r) => n + r.cny, 0).toFixed(7),
  };
  record(root, "summary", summary);
  console.log(JSON.stringify(summary));
  if (passed !== cases.length) process.exitCode = 1;
}

const live = process.argv[2] === "--live-p1-v1";
const root = resolve("evals/runs/p1-v1");
let temp;
try {
  requireFact(process.argv.length === 3 && (live || process.argv[2] === "--offline"));
  if (live) {
    credentials(parseEnv(readFileSync(".env", "utf8")));
    mkdirSync(resolve("evals/runs"), { recursive: true });
    requireFact(!existsSync(root));
    await evaluate(root, true);
  } else {
    temp = mkdtempSync(join(tmpdir(), "everdot-offline-"));
    await evaluate(join(temp, "run"), false);
  }
} catch {
  console.error(
    "P1 evaluation stopped. Check configuration, reservation and per-turn records. Do not replay.",
  );
  process.exitCode = 1;
} finally {
  if (temp) rmSync(temp, { recursive: true, force: true });
}
