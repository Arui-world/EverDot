import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { deviceGuard } from "../../../dist/packages/computer/src/device-guard.js";
import { deviceStore } from "../../../dist/apps/server/src/control.js";
import { devices } from "../../../dist/packages/worker/src/devices.js";
import { hash } from "../../../dist/packages/evidence/src/vault.js";
import { targetOf, checkedEffect } from "../../../dist/packages/runtime/src/device.js";

process.once("message", async ({ config, point }) => {
  const store = deviceStore(config, true);
  const node = new DatabaseSync(join(config.dir, "node.db"));
  const app = new DatabaseSync(join(config.dir, "app.db"));
  app.exec("CREATE TABLE effects(record TEXT)");
  const terminal = () => ({
    record: JSON.parse(app.prepare("SELECT record FROM effects").get().record),
  });
  const api = devices(store, terminal);
  const pair = generateKeyPairSync("ed25519");
  const key = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  function proof(kind) {
    const { nonce, message } = api.challenge(kind, "desk");
    const sig = sign(null, Buffer.from(message), pair.privateKey).toString("base64");
    return api.finish(nonce, key, sig, hash(key));
  }
  proof("pair");
  const goal = api.create({
    key: "test",
    application: "synthetic",
    process: "demo",
    device: "desk",
    pairing: 1,
    window: "one",
    control: "note",
    snapshot: hash("frame"),
    action: "write",
    text: "sample",
    expires: Date.now() + 120000,
  });
  const { revision, digest } = api.view(goal);
  api.change(goal, revision, "approve", digest);
  const { connection } = proof("connect");
  api.wake("desk", connection);
  const p = api.reserve();
  function park(at) {
    if (at !== point) return;
    process.send({ at, goal, operation: p.operation });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    throw Error("kill missed");
  }
  const guard = deviceGuard(
    node,
    {
      owner: p.owner,
      session: p.session,
      device: p.task.device,
      pairing: p.task.pairing,
      connection,
    },
    pair.privateKey,
    {
      connected: () => true,
      matches: () => true,
      redeem: async (permit, sig) => api.redeem(permit.goal, connection, sig),
    },
  );
  park("dispatch");
  const done = await guard.use(p, (permit) => {
    park("started");
    const record = {
      operation: permit.operation,
      digest: permit.digest,
      count: 1,
      target: targetOf(permit),
      result: "applied",
      content: hash(permit.task.text),
    };
    app.prepare("INSERT INTO effects VALUES(?)").run(JSON.stringify(record));
    park("applied");
    return checkedEffect(permit, record);
  });
  if (!done) throw Error("unexpected rejection");
  park("receipt");
  if (!api.reconcile(goal, guard.receipt(p.operation))) throw Error("not confirmed");
  park("settled");
  throw Error("checkpoint missed");
});
