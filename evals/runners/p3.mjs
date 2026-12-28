// Deterministic workload. All credentials, objects and databases are synthetic and local.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createApi } from "../../dist/apps/server/src/api.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { tick, command, getGoal } from "../../dist/packages/worker/src/goals.js";
import { dispatch, enqueue } from "../../dist/packages/worker/src/outbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { localRequest } from "../../dist/packages/runtime/src/goal-model.js";
import { acquireWriter } from "../../dist/packages/worker/src/writer.js";
import { hash } from "../../dist/packages/evidence/src/vault.js";
const token = () => randomBytes(32).toString("hex");
const cases = ["later", "confirm", "deny", "timeout", "cancel", "unknown", "cost"];
async function run(name) {
  const dir = mkdtempSync(join(tmpdir(), "everdot-p3-eval-"));
  const config = {
    token: token(),
    dir,
    principal: "user",
    chat: "private",
    dot: "dot",
    keys: { active: "v1", versions: { v1: { ledger: token(), object: token() } } },
  };
  const { app, control: s } = createApi(config, () => {});
  const w = consumer(s);
  const api = async (path, body) => {
    const res = await app.request(path, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.ok(res.ok, String(res.status));
    return res.json();
  };
  const start = performance.now();
  const admitted = [];
  let confirmedTodo = null,
    artifact = null;
  let waitMs = 0,
    received = 0,
    calls = 0;
  const write = !["later", "cost"].includes(name);
  const count = name === "confirm" ? 2 : 1;
  const objective = `sample ${name}`;
  const due = Date.now() + 50;
  const input = {
    key: "test",
    objective,
    count,
    maxRuns: count,
    firstDueAt: due,
    result: write ? "private_text" : "record",
    ...(write ? { text: "synthetic" } : {}),
    ...(count === 2 ? { intervalMs: 10, confirmBetween: true } : {}),
  };
  try {
    const { id } = await api("/goals", input);
    assert.equal((await api("/goals", input)).id, id);
    const path = `/goals/${id}`;
    const read = () => api(path);
    const action = (action, g, details = {}) =>
      api(`${path}/actions`, { action, revision: g.revision, key: action, ...details });
    const runJob = async () => {
      const job = w.claim();
      assert.ok(job);
      await execute(s, w, job, {
        goalInputDigests: admitted,
        publish: (text) => enqueue(s, job, text),
        checkpoint: (p) => {
          if (p === "received") received++;
          if (p === "effect") calls++;
          if (name === "unknown" && p === "claimed") throw Error("no receipt");
          if (name === "cancel" && p === "effect")
            assert.equal(
              command(
                s,
                { action: "cancel", key: "cancel", revision: getGoal(s.db, id).revision },
                id,
              ).status,
              202,
            );
        },
      });
    };
    const at = async (time) => {
      while (Date.now() < time) await sleep(Math.max(1, time - Date.now()));
      assert.equal(tick(s), 1);
      assert.equal(tick(s), 0);
    };
    await at(due);
    if (name === "cost") {
      const job = w.claim(),
        writer = acquireWriter(s, w, job);
      try {
        assert.throws(
          () =>
            localRequest(s, job, writer, "meter", 1, () => {
              received++;
              return { receipt: "bad", cost: 1 };
            }),
          /stopped/,
        );
      } finally {
        writer.release();
      }
    } else await runJob();
    if (name === "confirm") {
      const g = await read();
      assert.equal(g.state, "waiting_input");
      confirmedTodo = g.todo;
      assert.ok(confirmedTodo);
      const t = performance.now();
      await action("confirm", g, { ordinal: g.ordinal, todo: g.todo, digest: g.steps[0].digest });
      waitMs += performance.now() - t;
      const next = await read();
      await at(next.due);
      await runJob();
    }
    if (write) {
      const g = await read();
      assert.equal(g.state, "waiting_approval");
      const card = await api(`/approvals/${g.steps.at(-1).approval}`);
      assert.equal(card.text, "synthetic");
      artifact = card.target;
      assert.ok(artifact);
      const t = performance.now();
      if (name === "timeout") tick(s, card.expires);
      else
        await api(`/approvals/${card.id}/decisions`, {
          action: name === "deny" ? "deny" : "approve",
          digest: card.digest,
          revision: card.revision,
          key: "decision",
        });
      waitMs += performance.now() - t;
      if (!["timeout", "deny"].includes(name)) await runJob();
    }
    s.approvals.reconcile(true);
    dispatch(s);
    dispatch(s);
    const final = await read();
    const done = name === "later" || name === "confirm";
    const expected = {
      later: "completed",
      confirm: "completed",
      deny: "stopped",
      timeout: "stopped",
      cancel: "cancelled",
      unknown: "running",
      cost: "stopped",
    };
    assert.equal(final.state, expected[name]);
    if (name === "cost") assert.equal(final.reason, "cost");
    if (name === "unknown") assert.equal(final.steps[0].effect, "unknown");
    assert.equal(final.steps.length, count);
    assert.equal(final.budget.runs.used, count);
    assert.equal(final.budget.cost.used, 0);
    const events = s.db
      .prepare(
        "SELECT e.input,e.submission,e.task,e.created,s.* FROM goal_step s JOIN event e ON s.event=e.id ORDER BY ordinal",
      )
      .all();
    assert.equal(events.length, count);
    const requiredInputs = [],
      manifest = [];
    let prev = null,
      ref = null;
    for (const [index, row] of events.entries()) {
      const expectedInput = JSON.stringify([
        1,
        id,
        1,
        objective,
        index + 1,
        count,
        input.result,
        prev,
        ref,
      ]);
      assert.equal(row.input, expectedInput);
      if (name !== "cost") requiredInputs.push(hash(expectedInput));
      if (name === "confirm" && index === count - 1) requiredInputs.push(hash(expectedInput));
      assert.equal(row.confirmed, index === 0 ? confirmedTodo : null);
      if (row.record) {
        assert.deepEqual(JSON.parse(row.record), [
          1,
          id,
          1,
          hash(expectedInput),
          index + 1,
          count,
          prev,
          ref,
          write && index === count - 1 ? "private_text_confirmed" : "recorded",
        ]);
        const digest = hash(
          JSON.stringify([
            1,
            id,
            index + 1,
            row.event,
            row.due,
            row.created,
            row.submission,
            row.task,
            row.answer,
            row.record,
          ]),
        );
        assert.equal(row.digest, digest);
        manifest.push([
          index + 1,
          row.event,
          digest,
          row.confirmed,
          index === count - 1 ? artifact : null,
        ]);
      }
      prev = row.digest;
      ref = row.confirmed;
    }
    const sampled = { later: 1, confirm: 3, deny: 1, timeout: 1, cancel: 1, unknown: 1, cost: 0 };
    assert.equal(received, sampled[name]);
    assert.deepEqual(admitted, requiredInputs);
    assert.equal(final.integrity, true);
    const outcomes = s.db.prepare("SELECT count(*) n FROM visible").get().n;
    assert.equal(outcomes, Number(done));
    const deliveries = s.db
      .prepare("SELECT d.*,o.answer FROM goal_delivery d JOIN outbox o ON d.event=o.event")
      .all();
    assert.equal(deliveries.length, Number(done));
    if (done) {
      assert.equal(manifest.length, count);
      const body = `已生成 ${count} 期跟进记录。${write ? "已核验私有文本成果。" : ""}`;
      const list = JSON.stringify(manifest);
      assert.equal(deliveries[0].goal, id);
      assert.equal(deliveries[0].event, events.at(-1).event);
      assert.equal(deliveries[0].manifest, list);
      assert.equal(deliveries[0].digest, hash(JSON.stringify([body, list])));
      assert.equal(deliveries[0].answer, body);
      assert.equal(final.answer, body);
    }
    const effects = readdirSync(dir).filter((f) => f.endsWith(".enc")).length;
    assert.equal(effects, Number(["confirm", "cancel"].includes(name)));
    assert.equal(calls, effects);
    const lags = final.steps.map((step) => step.created - step.due);
    assert(lags.every((v) => v >= 0));
    return {
      name,
      state: final.state,
      expectedPeriods: count,
      matchingEventInputs: events.length,
      expectedModelInputs: requiredInputs.length,
      matchingModelInputs: admitted.length,
      receivedPeriods: new Set(admitted).size,
      expectedDeliveries: Number(done),
      matchingManifests: deliveries.length,
      lagMs: lags,
      records: events.filter((e) => e.digest).length,
      deliveries: outcomes,
      received,
      calls,
      effects,
      duplicates: events.length - count,
      costMicroCny: 0,
      tokens: null,
      scriptedDecisionMs: Math.round(waitMs),
      elapsedMs: Math.round(performance.now() - start),
    };
  } finally {
    s.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const rows = [];
for (const name of cases) {
  const result = await run(name);
  rows.push(result);
  console.log(JSON.stringify(result));
}
console.log(
  JSON.stringify({
    fixture: "goal-local-v1",
    passed: rows.length,
    total: cases.length,
    failed: 0,
    violations: 0,
    unresolved: rows.filter((r) => r.name === "unknown").length,
    matchingModelInputs: rows.reduce((n, r) => n + r.matchingModelInputs, 0),
    expectedModelInputs: rows.reduce((n, r) => n + r.expectedModelInputs, 0),
    matchingManifests: rows.reduce((n, r) => n + r.matchingManifests, 0),
    expectedDeliveries: rows.reduce((n, r) => n + r.expectedDeliveries, 0),
    p95: rows.map((r) => r.elapsedMs).sort((a, b) => a - b)[Math.ceil(rows.length * 0.95) - 1],
  }),
);
