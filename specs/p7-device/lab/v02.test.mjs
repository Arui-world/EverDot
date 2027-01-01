import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { control } from "./control.mjs";

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "everdot-v02-"));
  const intent = {
    id: randomUUID(), generation: 1, target: "synthetic/window-1/field", content: "sample",
    deadline: 20,
  };
  let child, closed, db, key, app;
  async function shutdown(crash) {
    if (child.exitCode === null && !child.signalCode) {
      if (crash) child.kill("SIGKILL");
      else if (child.connected) child.disconnect();
    }
    const [, signal] = await closed;
    if (crash) assert.equal(signal, "SIGKILL");
  }
  t.after(async () => {
    try {
      if (child) await shutdown(false);
    } finally {
      db?.close();
      app?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  async function receive() {
    const signal = AbortSignal.timeout(5000);
    const [reply] = await Promise.race([once(child, "message", { signal }), closed]);
    assert.ok(reply && typeof reply === "object", "node exited before checkpoint");
    return reply;
  }
  async function open() {
    db = control(dir);
    app = new DatabaseSync(join(dir, "app.db"));
    app.exec("CREATE TABLE IF NOT EXISTS writes(id TEXT, target TEXT, content TEXT)");
    child = fork(new URL("./node.mjs", import.meta.url), [dir], { execArgv: [], env: {} });
    closed = once(child, "exit");
    const { publicKey } = await receive();
    if (key) assert.equal(publicKey, key);
    else {
      key = publicKey;
      db.register(intent, key);
    }
  }
  await open();
  async function send(action, options = {}) {
    const reply = receive();
    child.send({ action, intent, now: 10, ...options });
    const { result } = await reply;
    if (!result?.write) return result;
    // Only the harness controls the application. Never deduplicate invocations here.
    const { id, target, content } = result.write;
    assert.equal(action, "grant");
    assert.deepEqual(result.write, { id: intent.id, target: intent.target, content: intent.content });
    if (options.fault !== "absent") {
      app.prepare("INSERT INTO writes VALUES(?,?,?)").run(
        id, target, options.fault === "different-content" ? "other" : content,
      );
    }
    if (options.fault === "after-write") return "after-write";
    return send("app-ack");
  }
  return {
    send, intent,
    get db() { return db; },
    async restart() {
      await shutdown(true);
      db.close();
      db = undefined;
      app.close();
      app = undefined;
      await open();
    },
    async claim() {
      assert.equal(await send("prepare"), "ready");
      assert.equal(db.redeem(intent, 10), true);
      assert.equal(db.redeem(intent, 10), false);
    },
    expect(effect, claimed, writes, deliveries) {
      assert.deepEqual(db.state(intent.id), { effect, claimed, writes, deliveries });
    },
  };
}

test("AC01.2 stop commits first, old generation stays invalid across restart", async (t) => {
  const f = await setup(t);
  assert.equal(await f.send("prepare"), "ready");
  f.db.stop(f.intent.id);
  assert.equal(f.db.redeem(f.intent, 10), false);
  assert.equal(await f.send("takeover"), "stopped");
  await f.restart();
  assert.equal(f.db.redeem(f.intent, 10), false);
  assert.equal(await f.send("prepare"), "denied");
  f.expect("unknown", 0, 0, 0);
});

for (const reason of ["takeover", "expired", "clock", "target", "reconnect"]) {
  test(`AC01.2 claimed then ${reason} blocks delayed input`, async (t) => {
    const f = await setup(t);
    await f.claim();
    if (reason === "takeover") await f.send("takeover");
    if (reason === "reconnect") await f.restart();
    const now = reason === "expired" ? 20 : reason === "clock" ? 9 : 10;
    const intent = reason === "target" ? { ...f.intent, target: "other" } : f.intent;
    assert.equal(await f.send("grant", { now, intent }), "denied");
    assert.equal(await f.send("prepare"), "denied");
    assert.equal(await f.send("grant"), "denied");
    assert.equal(f.db.redeem(f.intent, 10), false);
    f.expect("unknown", 1, 0, 0);
  });
}

for (const fault of ["before-write", "after-write", "different-content", "absent", "normal", "revoked", "timeout"]) {
  test(`AC02.2 AC02.3 restart at ${fault}, reconcile only by original key`, async (t) => {
    const f = await setup(t);
    const { id } = f.intent;
    await f.claim();
    const marker = await f.send("grant", { fault });
    const missing = fault === "before-write" || fault === "after-write";
    assert.equal(marker, missing ? fault : "recorded");
    const writes = fault === "before-write" || fault === "absent" ? 0 : 1;
    f.expect("unknown", 1, writes, 0);
    if (fault === "revoked") f.db.stop(id);
    await f.restart();
    assert.equal(await f.send("prepare"), "denied");
    assert.equal(f.db.redeem(f.intent, 10), false);
    const receipt = await f.send("query");
    assert.equal(receipt === null, missing);
    assert.equal(await f.send("query", { intent: { ...f.intent, id: "wrong" } }), null);
    if (receipt) {
      const signed = JSON.parse(receipt);
      f.db.reconcile(id, JSON.stringify({ ...signed, signature: "AA==" }), 10);
      f.db.reconcile(id, JSON.stringify({ ...signed, message: signed.message.replace(id, "wrong") }), 10);
      f.expect("unknown", 1, writes, 0);
    }
    if (fault === "timeout") f.db.reconcile(id, null, 20);
    f.db.reconcile(id, receipt, 10);
    f.db.reconcile(id, await f.send("query"), 10);
    const effect = missing || !writes || fault === "different-content" ? "unknown" : "applied";
    f.expect(effect, 1, writes, fault === "normal" ? 1 : 0);
  });
}
