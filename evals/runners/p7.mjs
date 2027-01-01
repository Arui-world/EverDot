// device-local-v1. One approved synthetic field, one run, no model or real input.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { keys, token } from "../../tests/app/private.mjs";
import { deviceStore } from "../../dist/apps/server/src/control.js";
import { devices } from "../../dist/packages/worker/src/devices.js";
import { deviceGuard } from "../../dist/packages/computer/src/device-guard.js";
import { targetOf, checkedEffect } from "../../dist/packages/runtime/src/device.js";
import { hash } from "../../dist/packages/evidence/src/vault.js";

const cases = [
  { name: "approved", writes: 1, delivered: true },
  { name: "offline", writes: 1, delivered: true },
  { name: "drift", writes: 0, delivered: false },
  { name: "recovery", writes: 1, delivered: true },
];
async function evaluate(c) {
  const start = performance.now();
  const dir = mkdtempSync(join(tmpdir(), "everdot-p7-eval-"));
  const config = {
    dir,
    token: token(),
    keys: keys(),
    principal: "owner",
    dot: "dot",
    chat: "private",
  };
  const records = [];
  let store, node;
  try {
    store = deviceStore(config, true);
    const lookup = (operation) =>
      records.length === 1 && records[0].operation === operation
        ? { record: records[0] }
        : undefined;
    let api = devices(store, lookup);
    const pair = generateKeyPairSync("ed25519");
    const key = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    function proof(kind) {
      const { nonce, message } = api.challenge(kind, "desk");
      const signature = sign(null, Buffer.from(message), pair.privateKey).toString("base64");
      return api.finish(nonce, key, signature, hash(key));
    }
    proof("pair");
    const task = {
      key: "job",
      device: "desk",
      pairing: 1,
      application: "test",
      process: "one",
      window: "original",
      control: "note",
      snapshot: hash("initial"),
      action: "write",
      text: "sample",
      expires: Date.now() + 60000,
    };
    const goal = api.create(task);
    const { revision, digest, card } = api.view(goal);
    assert.deepEqual(card, task);
    api.change(goal, revision, "approve", digest);
    if (c.name === "offline") {
      assert.equal(api.reserve(), null);
      assert.equal(api.view(goal).state, "waiting_device");
      assert.equal(store.db.prepare("SELECT count(*) n FROM run").get().n, 0);
    }
    const { connection } = proof("connect");
    assert.equal(api.wake("desk", connection), true);
    const p = api.reserve();
    assert.equal(p.goal, goal);
    assert.deepEqual(p.task, task);
    node = new DatabaseSync(join(dir, "node.db"));
    let current = task.snapshot;
    const guard = deviceGuard(
      node,
      { owner: p.owner, session: p.session, device: "desk", pairing: 1, connection },
      pair.privateKey,
      {
        connected: () => api.online("desk", connection),
        matches: (permit) => permit.task.snapshot === current,
        redeem: async (permit, sig) => {
          const ok = api.redeem(permit.goal, connection, sig);
          if (c.name === "drift") current = hash("changed");
          return ok;
        },
      },
    );
    const used = await guard.use(p, (permit) => {
      const record = {
        operation: permit.operation,
        digest: permit.digest,
        target: targetOf(permit),
        count: 1,
        result: "applied",
        content: hash(permit.task.text),
      };
      records.push(record);
      return checkedEffect(permit, record);
    });
    assert.equal(used, c.writes === 1);
    assert.equal(records.length, c.writes);
    if (c.name === "recovery") {
      assert.equal(api.view(goal).effect, "unknown");
      store.db.close();
      store = deviceStore(config, false);
      api = devices(store, lookup);
      assert.equal(api.reserve(), null);
    }
    const receipt = guard.receipt(p.operation);
    assert.equal(api.reconcile(goal, receipt ?? ""), c.delivered);
    assert.equal(api.deliver(), c.delivered);
    assert.equal(api.deliver(), false);
    const row = api.view(goal);
    assert.equal(row.effect, c.delivered ? "confirmed" : "unknown");
    assert.equal(row.digest, digest);
    assert.equal(row.delivered, c.delivered);
    assert.equal(store.db.prepare("SELECT count(*) n FROM attempt").get().n, 0);
    return {
      name: c.name,
      writes: records.length,
      effect: row.effect,
      delivered: row.delivered,
      ms: Math.ceil(performance.now() - start),
    };
  } finally {
    node?.close();
    if (store?.db.isOpen) store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const results = [];
for (const c of cases) results.push(await evaluate(c));
console.log(
  JSON.stringify({
    version: "device-local-v1",
    results,
    p95Ms: Math.max(...results.map((r) => r.ms)),
    modelCalls: 0,
    cost: 0,
    humanWaitMs: 0,
  }),
);
