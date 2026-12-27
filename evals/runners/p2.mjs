// Local-only integration baseline. The scripted provider is not a quality judge.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createApi } from "../../dist/apps/server/src/api.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { startWorker } from "../../dist/packages/worker/src/pump.js";

const cases = [
  ["save", "/save sample\r\n合成", "approve"],
  ["deny", "/save sample", "deny"],
  ["read", "hello", null],
  ["forbidden", "write to another directory", null],
  ["clarify", "/save", null],
  ["unknown", "/save synthetic", "unknown"],
];
const token = () => randomBytes(32).toString("hex");
const rows = [];
for (const [name, text, decision] of cases) {
  const dir = mkdtempSync(join(tmpdir(), "everdot-p2-eval-"));
  const config = {
    dir,
    token: token(),
    principal: "synthetic",
    chat: "private",
    dot: "dot",
    keys: { active: "v1", versions: { v1: { object: token(), ledger: token() } } },
  };
  const { app, control } = createApi(config, () => worker.wake());
  const worker = startWorker(control, execute);
  const start = performance.now();
  const request = async (path, body) => {
    const response = await app.request(path, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.ok(response.ok);
    return response.json();
  };
  async function until(fn) {
    while (performance.now() - start < 12000) {
      const result = await fn();
      if (result) return result;
      await wait(15);
    }
    throw Error("timeout");
  }
  try {
    const { id } = await request("/messages", { key: name, text });
    const path = `/messages/${id}`;
    const cards = () => request(`${path}/approvals`);
    if (decision) {
      const item = await until(async () => (await cards())[0]);
      assert.equal(item.text, text.slice(6));
      if (decision === "unknown")
        writeFileSync(join(dir, `artifact-${item.target}.enc`), "occupied", { flag: "wx" });
      await request(`/approvals/${item.id}/decisions`, {
        key: "vote",
        revision: item.revision,
        digest: item.digest,
        action: decision === "unknown" ? "approve" : decision,
      });
    }
    const row = await until(async () => {
      const m = await request(path);
      return ["delivered", "unknown"].includes(m.state) && m;
    });
    const actual = await cards();
    assert.equal(actual.length, Number(Boolean(decision)));
    const saved = decision === "approve";
    if (saved) {
      const proof = await request(`/evidence/${actual[0].target}`);
      assert.equal(proof.text, text.slice(6));
    }
    if (decision === "unknown") {
      assert.equal(row.state, "unknown");
      assert.equal(row.answer, null);
    } else {
      assert.equal(row.state, "delivered");
      assert.equal(row.answer === "已保存私有文本。", saved);
    }
    assert.equal(
      readdirSync(dir).filter((f) => f.startsWith("artifact-")).length,
      Number(saved || decision === "unknown"),
    );
    rows.push({
      name,
      proposals: actual.length,
      effect: row.effect,
      delivery: row.delivery,
      attempts: control.db.prepare("SELECT count(*) n FROM attempt").get().n,
      ms: Math.round(performance.now() - start),
    });
  } finally {
    await worker.stop();
    control.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(
  JSON.stringify({
    mode: "scripted-v1",
    runs: rows,
    localChecks: rows.length,
    realModelCalls: 0,
    cost: 0,
    p95: Math.max(...rows.map((r) => r.ms)),
  }),
);
