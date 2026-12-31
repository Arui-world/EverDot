import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { fixture } from "./fixture.mjs";
import { keys } from "./private.mjs";
import { deviceStore, openControl } from "../../dist/apps/server/src/control.js";
import { devices } from "../../dist/packages/worker/src/devices.js";
import { deviceMessage } from "../../dist/packages/core/src/device.js";
import { hash } from "../../dist/packages/evidence/src/vault.js";
import { targetOf, checkedEffect } from "../../dist/packages/runtime/src/device.js";
import { queueBlocked } from "../../dist/packages/worker/src/inbox.js";
import { deviceGuard } from "../../dist/packages/computer/src/device-guard.js";
import { deviceWeb } from "../../dist/apps/server/src/device-web.js";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

function setup(t, realClock = false) {
  const { config, connections } = fixture(t);
  config.keys = keys();
  const proof = new Map();
  let now = Date.now();
  function open(init = false) {
    const store = deviceStore(config, init);
    connections.add(store.db);
    return {
      api: devices(store, (op) => proof.get(op), realClock ? Date.now : () => now),
      db: store.db,
    };
  }
  const { api, db } = open(true);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const signed = (message) => sign(null, Buffer.from(message), privateKey).toString("base64");
  function connect(kind = "connect", service = api) {
    const { nonce, message } = service.challenge(kind, "desk");
    return service.finish(nonce, key, signed(message), hash(key));
  }
  const task = {
    key: "task1",
    device: "desk",
    pairing: 1,
    application: "app",
    process: "p1",
    window: "w1",
    control: "field",
    snapshot: hash("frame"),
    action: "read",
    expires: now + 90000,
  };
  const write = { ...task, action: "write", text: "synthetic secret" };
  function change(goal, action) {
    const { revision, digest } = api.view(goal);
    api.change(goal, revision, action, digest);
  }
  function start(a = write) {
    connect("pair");
    const goal = api.create(a);
    if (a.action === "write") change(goal, "approve");
    const { connection } = connect();
    assert.equal(api.wake("desk", connection), true);
    const p = api.reserve();
    assert.equal(p.goal, goal);
    return p;
  }
  function redeem(p) {
    return api.redeem(p.goal, p.connection, signed(deviceMessage("redeem", p, "")));
  }
  function confirm(p, pixels) {
    const content = pixels
      ? createHash("sha256").update(pixels).digest("hex")
      : hash(p.task.text ?? "sample");
    const record = {
      operation: p.operation,
      digest: p.digest,
      target: targetOf(p),
      content,
      result: p.task.action === "write" ? "applied" : "observed",
      count: 1,
    };
    const { x, y, width, height } = p.task;
    proof.set(p.operation, {
      record,
      capture: { operation: p.operation, digest: p.digest, x, y, width, height, pixels: content },
    });
    return signed(deviceMessage("receipt", p, checkedEffect(p, record)));
  }
  return {
    api,
    privateKey,
    connections,
    db,
    config,
    open,
    key,
    signed,
    task,
    write,
    connect,
    change,
    start,
    redeem,
    confirm,
    proof,
    advance: (ms) => {
      now += ms;
    },
  };
}

test("AC01.1 device isolation, owner fingerprint, expiry and proof replay", (t) => {
  const f = setup(t),
    { api, key, signed } = f;
  assert.throws(() => openControl(f.config), /Incompatible/);
  assert.throws(() => deviceStore({ ...f.config, dot: "other" }), /Binding/);
  assert.throws(() => api.create(f.task), /grant/);
  assert.throws(() => f.connect(), /unpaired/);
  const a = api.challenge("pair", "desk");
  assert.throws(() => api.finish(a.nonce, key, signed(a.message), "wrong"), /denied/);
  assert.throws(() => api.finish(a.nonce, key, signed(a.message), hash(key)), /denied/);
  const b = api.challenge("pair", "desk");
  f.advance(60000);
  assert.throws(() => api.finish(b.nonce, key, signed(b.message), hash(key)), /denied/);
  f.connect("pair");
  const { connection } = f.connect();
  const other = f.open().api;
  const replacement = f.connect("connect", other);
  assert.equal(api.online("desk", connection), false);
  assert.equal(other.online("desk", replacement.connection), true);
  const old = api.create(f.task);
  assert.equal(f.connect("pair").pairing, 2);
  assert.equal(api.view(old).state, "stopped");
  assert.throws(() => api.create({ ...f.task, key: "fresh" }), /grant/);
});

test("AC01.2 exact write, idempotency, stale decisions and one-use reads", (t) => {
  const f = setup(t),
    { api, write, db } = f;
  f.connect("pair");
  const goal = api.create(write);
  assert.equal(api.create(write), goal);
  assert.throws(() => api.create({ ...write, text: "other" }), /conflict/);
  assert.throws(() => api.create({ ...f.task, text: "write" }), /fields/);
  const { connection } = f.connect();
  assert.equal(api.wake("desk", connection), false);
  assert.equal(api.reserve(), null);
  const card = api.view(goal);
  assert.deepEqual(card.card, write);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM device_call").get()).includes(write.text));
  assert.throws(() => api.change(goal, 1, "approve", "wrong"), /stale/);
  f.change(goal, "deny");
  assert.throws(() => api.change(goal, 1, "approve", card.digest), /stale/);
  const read = api.create({ ...f.task, key: "read" });
  api.wake("desk", connection);
  const p = api.reserve();
  assert.equal(p.goal, read);
  assert.equal(f.redeem({ ...p, task: write }), false);
  assert.equal(f.redeem(p), true);
  assert.equal(f.redeem(p), false);
  assert.equal(api.reserve(), null);
});

test("AC01.2 CR01 expiry survives a wall-clock rollback and node reopen", async (t) => {
  const f = setup(t);
  const p = f.start();
  let now = p.deadline,
    inputs = 0,
    redemptions = 0;
  async function attempt() {
    const db = new DatabaseSync(join(f.config.dir, "expired.db"));
    try {
      const guard = deviceGuard(
        db,
        { ...p, device: p.task.device, pairing: p.task.pairing },
        f.privateKey,
        {
          connected: () => true,
          matches: () => true,
          redeem: async (permit, signature) => {
            redemptions++;
            return f.api.redeem(permit.goal, permit.connection, signature);
          },
        },
        () => now,
        () => 0,
      );
      return await guard.use(p, () => {
        inputs++;
        return hash("unexpected");
      });
    } finally {
      db.close();
    }
  }
  assert.equal(await attempt(), false);
  now -= 100;
  const retried = await attempt();
  assert.deepEqual({ inputs, redemptions, retried }, { inputs: 0, redemptions: 0, retried: false });
});

for (const action of ["read", "write"]) {
  test(`AC02.2 CR02 already connected before ${action} without another wake`, (t) => {
    const f = setup(t);
    f.connect("pair");
    const { connection } = f.connect();
    assert.equal(f.api.wake("desk", connection), false);
    const goal = f.api.create(action === "read" ? f.task : f.write);
    if (action === "write") {
      assert.equal(f.api.reserve(), null);
      f.change(goal, "approve");
    }
    const p = f.api.reserve();
    assert.equal(p?.goal, goal);
    assert.equal(p.connection, connection);
    assert.equal(f.api.reserve(), null);
  });
}

test("AC02.2 CR02 blocked wake resumes on original device only after reconciliation", (t) => {
  const f = setup(t);
  const first = f.start();
  assert.equal(f.redeem(first), true);
  f.api.disconnect("desk", first.connection);
  const next = f.api.create({ ...f.task, key: "next" });
  const cancelled = f.api.create({ ...f.task, key: "cancelled" });
  const expired = f.api.create({ ...f.task, key: "expired", expires: f.task.expires - 89000 });
  const { connection } = f.connect();
  assert.equal(f.api.wake("desk", connection), false);
  assert.equal(f.api.reserve(), null);
  f.change(cancelled, "cancel");
  f.advance(1000);
  assert.equal(f.api.reconcile(first.goal, "missing"), false);
  assert.equal(f.api.reserve(), null);
  assert.equal(f.db.prepare("SELECT count(*) n FROM run").get().n, 1);
  assert.equal(f.api.reconcile(first.goal, f.confirm(first)), true);
  const p = f.api.reserve();
  assert.equal(p?.goal, next);
  assert.equal(p.connection, connection);
  assert.equal(f.api.view(cancelled).state, "cancelled");
  assert.equal(f.api.view(expired).state, "stopped");
  assert.equal(f.redeem(p), true);
  assert.equal(f.api.reconcile(next, f.confirm(p)), true);
  assert.equal(f.api.reserve(), null);
});

test("AC02.2 offline waiting, wrong device, cancellation and no empty runs", (t) => {
  const f = setup(t),
    { api, db } = f;
  f.connect("pair");
  const goal = api.create(f.task);
  assert.equal(api.reserve(), null);
  const { connection } = f.connect();
  assert.equal(api.wake("other", connection), false);
  assert.equal(api.wake("desk", connection), true);
  assert.equal(api.wake("desk", connection), false);
  api.disconnect("desk", connection);
  assert.equal(api.view(goal).state, "waiting_device");
  f.change(goal, "cancel");
  assert.equal(api.wake("desk", f.connect().connection), false);
  assert.equal(api.reserve(), null);
  assert.equal(db.prepare("SELECT count(*) n FROM run").get().n, 0);
});

for (const reason of ["cancel", "revoke", "expired", "disconnect", "lease"]) {
  test(`AC01.2 stop before redemption: ${reason}`, (t) => {
    const f = setup(t),
      p = f.start();
    if (reason === "expired") f.advance(90000);
    else if (reason === "lease") f.advance(15000);
    else if (reason === "disconnect") f.api.disconnect("desk", p.connection);
    else f.change(p.goal, reason);
    assert.equal(f.redeem(p), false);
    assert.equal(f.api.reconcile(p.goal, f.confirm(p)), false);
    assert.equal(f.api.deliver(), false);
    assert.equal(queueBlocked(f.db), true);
  });
}

for (const reason of ["cancel", "revoke", "expired", "valid"]) {
  test(`AC02.3 authenticated receipt after restart: ${reason}`, (t) => {
    const f = setup(t),
      p = f.start();
    assert.equal(f.redeem(p), true);
    assert.equal(f.api.reserve(), null);
    assert.throws(() => f.connect("pair"), /denied/);
    const sig = f.confirm(p);
    if (reason === "expired") f.advance(90000);
    else if (reason !== "valid") f.change(p.goal, reason);
    f.db.close();
    const { api, db } = f.open();
    assert.equal(api.reconcile(p.goal, "invalid"), false);
    const rec = f.proof.get(p.operation).record;
    rec.count = 2;
    assert.equal(api.reconcile(p.goal, sig), false);
    rec.count = 1;
    rec.content = hash("different");
    assert.equal(api.reconcile(p.goal, sig), false);
    assert.equal(queueBlocked(db), true);
    rec.content = hash(p.task.text);
    assert.equal(api.reconcile(p.goal, sig), true);
    assert.equal(api.reconcile(p.goal, sig), false);
    assert.equal(queueBlocked(db), false);
    assert.equal(api.deliver(), reason === "valid");
    assert.equal(api.deliver(), false);
    assert.equal(db.prepare("SELECT count(*) n FROM visible").get().n, Number(reason === "valid"));
    assert.equal(db.prepare("SELECT count(*) n FROM attempt").get().n, 0);
  });
}
test("AC02.5 capture requires independent bounds and exact pixels, subject to revocation", (t) => {
  const f = setup(t),
    { api } = f;
  const p = f.start({ ...f.task, action: "capture", x: 4, y: 7, width: 2, height: 1 });
  assert.equal(f.redeem(p), true);
  const pixels = Buffer.alloc(8, 2),
    sig = f.confirm(p, pixels);
  const proof = f.proof.get(p.operation);
  proof.capture.x = 0;
  assert.throws(() => api.reconcile(p.goal, sig, pixels), /capture/);
  proof.capture.x = 4;
  assert.throws(() => api.reconcile(p.goal, sig, Buffer.alloc(12)), /capture/);
  assert.throws(() => api.reconcile(p.goal, sig, Buffer.alloc(8)), /pixels/);
  assert.equal(api.reconcile(p.goal, sig, pixels), true);
  assert.throws(() => api.readCapture(p.goal, "other"), /scope/);
  assert.equal(api.readCapture(p.goal, p.operation), pixels.toString("base64"));
  f.change(p.goal, "revoke");
  assert.throws(() => api.readCapture(p.goal, p.operation), /available/);
  assert.equal(api.deliver(), false);
  f.connect("pair");
  assert.throws(() => api.readCapture(p.goal, p.operation), /available/);
});
for (const race of ["ok", "takeover", "clock", "target", "disconnect", "crash"]) {
  test(`AC01.2 node durable exclusion and final check: ${race}`, async (t) => {
    const f = setup(t),
      p = f.start();
    const path = join(f.config.dir, "node.db");
    const binding = { ...p, device: p.task.device, pairing: p.task.pairing };
    let stopped = false,
      now = p.deadline - 100,
      elapsed = 1,
      writes = 0;
    const channel = {
      connected: () => !stopped || race !== "disconnect",
      matches: () => !stopped || race !== "target",
      redeem: async (permit, signature) => {
        const result = f.api.redeem(permit.goal, permit.connection, signature);
        assert.equal(result, true);
        if (race === "clock") elapsed += 200;
        if (race === "takeover") assert.equal(other.takeover(), false);
        stopped = true;
        return result;
      },
    };
    const open = () => {
      const db = new DatabaseSync(path);
      f.connections.add(db);
      return deviceGuard(
        db,
        binding,
        f.privateKey,
        channel,
        () => now,
        () => elapsed,
      );
    };
    const a = open(),
      other = open();
    const apply = () => {
      writes++;
      if (race === "crash") throw Error("lost reply");
      f.confirm(p);
      return checkedEffect(p, f.proof.get(p.operation).record);
    };
    if (race === "crash") await assert.rejects(a.use(p, apply), /lost reply/);
    else assert.equal(await a.use(p, apply), race === "ok");
    assert.equal(await other.use(p, apply), false);
    assert.equal(writes, Number(["crash", "ok"].includes(race)));
    const sig = open().receipt(p.operation);
    if (race === "ok") {
      assert.ok(sig);
      assert.equal(f.api.reconcile(p.goal, sig), true);
      assert.equal(f.api.deliver(), true);
    } else {
      assert.equal(sig, null);
      assert.equal(queueBlocked(f.db), true);
    }
  });
}

test("AC02.2 CR02 worker matches approval from another store, ignores superseded connection", (t) => {
  const f = setup(t);
  f.connect("pair");
  const stale = f.connect();
  const web = f.open().api;
  const goal = web.create(f.write);
  const card = web.view(goal);
  web.change(goal, card.revision, "approve", card.digest);
  const worker = f.open().api;
  const current = f.connect("connect", worker);
  assert.equal(f.api.wake("desk", stale.connection), false);
  assert.equal(f.api.reserve(), null);
  const permit = worker.reserve();
  assert.equal(permit?.goal, goal);
  assert.equal(permit.connection, current.connection);
});

test("AC03 independent clients share owner state, stale approvals fail and responses are private", async (t) => {
  const f = setup(t, true);
  f.connect("pair");
  const { key, action, expires, ...target } = f.task;
  const clients = Array.from({ length: 3 }, () => {
    const { control, app } = deviceWeb(f.config, target);
    f.connections.add(control.db);
    return (data, token = f.config.token) =>
      app.request("http://127.0.0.1/tasks", {
        method: data ? "POST" : "GET",
        headers: {
          host: "127.0.0.1",
          origin: "http://127.0.0.1",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: data ? JSON.stringify(data) : undefined,
      });
  });
  const [web, pwa, desktop] = clients;
  assert.equal((await web(f.write, "other")).status, 401);
  assert.equal((await web({ ...f.write, control: "elsewhere" })).status, 409);
  const { goal } = await (await web(f.write)).json();
  assert.ok(goal);
  const response = await pwa();
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const [card] = (await response.json()).tasks;
  assert.equal(card.goal, goal);
  assert.deepEqual(card.card, f.write);
  const approval = {
    key: "cmd",
    goal,
    action: "approve",
    revision: card.revision,
    digest: card.digest,
  };
  assert.equal((await pwa(approval)).status, 200);
  assert.equal((await pwa(approval)).status, 200);
  assert.equal((await desktop({ ...approval, key: "stale" })).status, 409);
  assert.equal((await desktop({ ...approval, action: "cancel" })).status, 409);
  const { connection } = f.connect();
  f.api.wake("desk", connection);
  const p = f.api.reserve();
  assert.equal(f.redeem(p), true);
  assert.equal(f.api.reconcile(goal, f.confirm(p)), true);
  assert.equal(f.api.deliver(), true);
  const [last] = (await (await desktop()).json()).tasks;
  assert.equal(last.goal, goal);
  assert.equal(last.requestKey, f.write.key);
  assert.equal(last.delivered, true);
  assert.equal(last.card, undefined);
  assert.equal(last.dot, card.dot);
  assert.equal((await desktop(undefined, "other")).status, 401);
});
