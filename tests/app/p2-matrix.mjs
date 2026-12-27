import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync, existsSync, readdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { local } from "./private.mjs";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { enqueue, dispatch } from "../../dist/packages/worker/src/outbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { reconcileExisting } from "../../dist/apps/server/src/reconcile.js";
import { ledger } from "../../dist/packages/worker/src/ledger.js";
import { vault } from "../../dist/packages/evidence/src/vault.js";
export async function killAt(t, point, { unknown = false, revoke = "" } = {}) {
  const { config, store, connect } = local(t);
  const calls = join(config.dir, "calls");
  const record = (p) => {
    if (p === "invoke" || p === "generation") appendFileSync(calls, `${p}\n`);
  };
  const event = store.accept({ key: "test", text: "/save synthetic" }).id;
  const w = consumer(store),
    job = w.claim();
  await execute(store, w, job, { publish: () => assert.fail(), checkpoint: record });
  const before = store.approvals.byEvent(event);
  assert.equal(before.state, "pending");
  const child = fork(new URL("./p2-child.mjs", import.meta.url), [], {
    execArgv: [],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  child.send({ config, point, event });
  const marker = join(config.dir, "barrier");
  let exitSignal;
  try {
    const until = Date.now() + 15000;
    while (!existsSync(marker) && Date.now() < until && child.exitCode === null) await delay(10);
    assert.equal(readFileSync(marker, "utf8"), point);
    if (revoke === "before") store.db.exec("UPDATE binding SET enabled=0");
  } finally {
    child.kill("SIGKILL");
    const [code, signal] = await exited;
    assert.equal(code, null);
    assert.equal(signal, "SIGKILL");
    exitSignal = signal;
  }
  if (revoke === "after") store.db.exec("UPDATE binding SET enabled=0");
  // Simulate the passage of one lease period only after the original process is gone.
  store.db.exec("UPDATE inbox SET expires=0");
  const counts = () => readFileSync(calls, "utf8").trim().split("\n");
  const original = counts();
  for (let pass = 0; pass < 2; pass++) {
    if (unknown) {
      const objects = vault(config.dir, config.keys);
      ledger(store.db, store.write, store.session, {
        ...objects,
        read() {
          throw Error("no receipt");
        },
      }).reconcile(true);
    } else reconcileExisting(config.dir, config.keys);
    const s = connect(),
      worker = consumer(s),
      next = worker.claim();
    if (next)
      await execute(s, worker, next, {
        publish: (text) => enqueue(s, next, text),
        checkpoint: record,
      });
    dispatch(s);
  }
  const i = store.approvals.byEvent(event);
  const rows = (table) => store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n;
  assert.equal(i.id, before.id);
  assert.equal(i.task, before.task);
  assert.equal(i.submission, before.submission);
  assert.equal(rows("decision"), 1);
  const noWrite = point === "claimed";
  assert.equal(
    i.status,
    unknown || noWrite ? "unknown" : "confirmed",
    JSON.stringify(store.read()),
  );
  const effects = readdirSync(config.dir).filter((f) => f.startsWith("artifact-")).length;
  assert.equal(effects, noWrite ? 0 : 1);
  const invocations = counts().filter((p) => p === "invoke").length;
  assert.equal(invocations, effects);
  const delivery = revoke || unknown || point === "generation" || noWrite ? 0 : 1;
  assert.equal(rows("outbox"), delivery);
  assert.equal(rows("visible"), delivery);
  if (!delivery) assert.deepEqual(counts(), original);
  if (i.status === "confirmed") assert.equal(store.approvals.verify(i).text, "synthetic");
  const model = counts().filter((p) => p === "generation").length;
  assert.equal(model, delivery || point === "generation" ? 2 : 1);
  if (point === "generation") assert.equal(store.read()[0].error, "budget_exhausted");
  if (revoke) assert.equal(store.authorized(), false);
  return { point, signal: exitSignal, status: i.status, invocations, effects, model, delivery };
}
