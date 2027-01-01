import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { keys, token } from "../../../tests/app/private.mjs";
import { deviceStore } from "../../../dist/apps/server/src/control.js";
import { devices } from "../../../dist/packages/worker/src/devices.js";
import { queueBlocked } from "../../../dist/packages/worker/src/inbox.js";
import { hash } from "../../../dist/packages/evidence/src/vault.js";

async function run(point) {
  const dir = mkdtempSync(join(tmpdir(), "everdot-p7-crash-"));
  const config = {
    dir,
    token: token(),
    keys: keys(),
    principal: "user",
    dot: "dot",
    chat: "private",
  };
  const child = fork(new URL("./crash-child.mjs", import.meta.url), [], { env: {}, execArgv: [] });
  const exit = once(child, "exit");
  const databases = [];
  try {
    const wait = once(child, "message", { signal: AbortSignal.timeout(20000) });
    child.send({ config, point });
    const [hit] = await Promise.race([wait, exit]);
    assert.equal(hit?.at, point);
    child.kill("SIGKILL");
    assert.equal((await exit)[1], "SIGKILL");
    const store = deviceStore(config, false);
    databases.push(store.db);
    const app = new DatabaseSync(join(dir, "app.db"), { readOnly: true });
    databases.push(app);
    const node = new DatabaseSync(join(dir, "node.db"), { readOnly: true });
    databases.push(node);
    const rows = () => app.prepare("SELECT record FROM effects").all();
    const n = ["dispatch", "started"].includes(point) ? 0 : 1;
    const known = ["receipt", "settled"].includes(point);
    assert.equal(rows().length, n);
    const lookup = (op) => {
      const records = rows().map((r) => JSON.parse(r.record));
      if (records.length !== 1 || records[0].operation !== op) return;
      return { record: records[0] };
    };
    if (n) assert.equal(lookup(hit.operation).record.content, hash("sample"));
    const api = devices(store, lookup);
    const log = node.prepare("SELECT * FROM node_action WHERE operation=?").get(hit.operation);
    assert.equal(log?.state, point === "dispatch" ? undefined : known ? "recorded" : "started");
    const signature = log?.signature ?? "";
    assert.equal(api.reconcile(hit.goal, signature), point === "receipt");
    assert.equal(api.reconcile(hit.goal, signature), false);
    assert.equal(api.reserve(), null);
    assert.equal(api.deliver(), known);
    assert.equal(api.deliver(), false);
    assert.equal(queueBlocked(store.db), !known);
    assert.equal(api.view(hit.goal).effect, known ? "confirmed" : "unknown");
    assert.equal(store.db.prepare("SELECT count(*) n FROM visible").get().n, Number(known));
    assert.equal(store.db.prepare("SELECT count(*) n FROM run").get().n, 1);
    assert.equal(rows().length, n);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await exit;
    for (const db of databases) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
for (const point of ["dispatch", "started", "applied", "receipt", "settled"]) {
  for (let i = 0; i < 10; i++) await run(point);
  console.log("synthetic", point, "10/10");
}
