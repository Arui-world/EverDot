import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { connectWindowsMcp } from "../../dist/packages/computer/src/windows-mcp.js";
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

// The mock owns only synthetic desktop data, never the node signing key or
// service database. Its application journal is separate from its MCP replies.
function mcpLab(t, fault = "", action = "write") {
  const f = setup(t, true);
  const {
    config: { dir },
  } = fixture(t);
  const calls = () =>
    existsSync(join(dir, "calls"))
      ? readFileSync(join(dir, "calls"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  const pixels = Buffer.from([0, 0, 0, 255]);
  const app = new DatabaseSync(join(dir, "application.db"));
  t.after(() => app.close());
  app.exec(
    "CREATE TABLE journal(operation TEXT PRIMARY KEY, target TEXT, digest TEXT, content TEXT) STRICT",
  );
  let permit,
    guard,
    checks = 0;
  const region = [4, 7, 5, 8];
  const task =
    action === "write"
      ? f.write
      : action === "read"
        ? f.task
        : { ...f.task, action, x: 4, y: 7, width: 1, height: 1 };
  function bind(request = task) {
    checks = 0;
    if (guard) {
      const goal = f.api.create(request);
      f.change(goal, "approve");
      permit = f.api.reserve();
      assert.equal(permit.goal, goal);
      return { permit, guard };
    }
    permit = f.start(request);
    const db = new DatabaseSync(join(dir, "node.db"));
    f.connections.add(db);
    guard = deviceGuard(
      db,
      { ...permit, device: task.device, pairing: task.pairing },
      f.privateKey,
      {
        connected: () => true,
        matches: (p) => p.operation === permit.operation && targetOf(p) === targetOf(permit),
        redeem: async (p, sig) => {
          const ok = f.api.redeem(p.goal, p.connection, sig);
          if (fault === "stop" && p.task.action === "write") guard.takeover();
          return ok;
        },
      },
    );
    return { permit, guard };
  }
  const host = {
    scope(p) {
      if (p.operation !== permit.operation) return;
      const action = p.task.action;
      const writing = action === "write";
      checks++;
      if (writing && fault === "drift" && checks === 2) return;
      if (writing && fault === "takeover" && checks === 2) guard.takeover();
      return {
        target: writing && fault === "target" ? hash("neighbor") : targetOf(permit),
        operation: permit.operation,
        digest: permit.digest,
        action,
        label: writing && fault === "staleLabel" ? 8 : 7,
        window: writing && fault === "staleWindow" ? 502 : 501,
        region: fault === "region" ? [0, 0, 8, 8] : region,
      };
    },
    evidence(operation) {
      const entry = app.prepare("SELECT * FROM journal WHERE operation=?").get(operation);
      if (!entry) return;
      const action = permit.task.action;
      if (action === "write" && fault === "late-cancel") f.change(permit.goal, "cancel");
      const record = {
        ...entry,
        count: 1,
        result: action === "write" ? "applied" : "observed",
      };
      const capture = {
        operation,
        digest: permit.digest,
        x: 4,
        y: 7,
        width: 1,
        height: 1,
        pixels: entry.content,
      };
      f.proof.set(operation, { record, capture });
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );
      return {
        record,
        image: {
          proof: capture,
          pngDigest: createHash("sha256").update(png).digest("hex"),
          rgba: pixels,
        },
      };
    },
  };
  async function connect() {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./windows-mcp-peer.mjs", import.meta.url)), dir, fault],
      { stdio: ["pipe", "pipe", "ignore", "ipc"], env: {}, cwd: dir },
    );
    child.on("message", ({ name, args }) => {
      let content;
      if (permit && action === "write" && name === "Type" && args.label === 7)
        content = hash(fault === "conflict" ? "wrong" : args.text);
      if (permit?.task.action === "read" && name === "Snapshot" && args.window === 501)
        content = hash("sample");
      if (
        permit &&
        action === "capture" &&
        name === "Screenshot" &&
        JSON.stringify(args.region) === JSON.stringify(region)
      )
        content = createHash("sha256").update(pixels).digest("hex");
      if (content)
        app
          .prepare("INSERT INTO journal VALUES(?,?,?,?)")
          .run(permit.operation, targetOf(permit), permit.digest, content);
      child.send("done");
    });
    const exit = once(child, "close");
    function close() {
      if (child.exitCode === null && !child.killed) child.kill();
    }
    t.after(async () => {
      close();
      await exit;
    });
    const schema = (name, type) =>
      hash(JSON.stringify({ type: "object", properties: { [name]: { type } } }));
    return connectWindowsMcp(
      { input: child.stdin, output: child.stdout, close },
      {
        serverVersion: "0.9.1",
        timeoutMs: fault === "timeout" ? 600 : 4000,
        schemas: {
          read: schema("window", "integer"),
          write: schema("text", "string"),
          capture: schema("region", "array"),
        },
      },
      host,
    );
  }
  async function prepare(mcp) {
    if (action !== "write") return;
    assert.equal(mcp.supports("write"), false);
    const { permit: read, guard } = bind({
      ...f.task,
      key: "priorRead",
      snapshot: fault === "staleFrame" ? hash("previous") : f.task.snapshot,
    });
    assert.equal(await mcp.execute(guard, read), true);
    assert.equal(f.api.reconcile(read.goal, guard.receipt(read.operation)), true);
    assert.equal(f.api.deliver(), true);
    assert.equal(mcp.supports("read"), false);
    assert.deepEqual(calls(), [snapshotCall]);
  }
  const redeemed = () =>
    f.db.prepare("SELECT redeemed FROM device_call WHERE operation=?").get(permit.operation)
      .redeemed;
  return { api: f.api, connect, prepare, bind, calls, pixels, redeemed };
}
const snapshotCall = {
  name: "Snapshot",
  arguments: {
    window: 501,
    use_vision: false,
    use_annotation: false,
    use_dom: false,
    use_ui_tree: true,
  },
};
for (const [action, name, args] of [
  [
    "write",
    "Type",
    { label: 7, text: "synthetic secret", clear: true, caret_position: "idle", press_enter: false },
  ],
  [
    "read",
    "Snapshot",
    { window: 501, use_vision: false, use_annotation: false, use_dom: false, use_ui_tree: true },
  ],
  ["capture", "Screenshot", { region: [4, 7, 5, 8], use_annotation: false }],
]) {
  test(`AC02.1 Windows-MCP synthetic ${name} binds exact arguments, receipt and one delivery`, async (t) => {
    const { connect, prepare, bind, api, calls, pixels } = mcpLab(t, "", action);
    const mcp = await connect();
    await prepare(mcp);
    assert.ok(mcp.supports(action));
    for (const invalid of ["click", "PowerShell", "Click"])
      assert.equal(mcp.supports(invalid), false);
    const { guard, permit: p } = bind();
    const first = mcp.execute(guard, p); // second attempt races with redemption
    assert.equal(await mcp.execute(guard, p), false);
    assert.equal(await first, true);
    assert.equal(await (await connect()).execute(guard, p), false);
    assert.deepEqual(calls(), [
      ...(action === "write" ? [snapshotCall] : []),
      { name, arguments: args },
    ]);
    const receipt = guard.receipt(p.operation);
    assert.ok(receipt);
    assert.equal(api.reconcile(p.goal, receipt, action === "capture" ? pixels : undefined), true);
    assert.equal(api.reconcile(p.goal, receipt), false);
    assert.equal(api.deliver(), true);
    assert.equal(api.deliver(), false);
    assert.equal(api.view(p.goal).delivered, true);
    if (action === "capture")
      assert.equal(api.readCapture(p.goal, p.operation), pixels.toString("base64"));
  });
}
for (const fault of ["cold", "reconnect", "staleLabel", "staleWindow", "staleFrame"]) {
  test(`AC01.2 Windows-MCP CR04 ${fault} blocks Type before redemption`, async (t) => {
    const { connect, prepare, bind, calls, redeemed } = mcpLab(t, fault);
    let mcp = await connect();
    if (fault !== "cold") await prepare(mcp);
    if (fault === "reconnect") {
      mcp.close();
      mcp = await connect();
    }
    const { guard, permit } = bind();
    assert.equal(await mcp.execute(guard, permit), false);
    assert.equal(redeemed(), 0);
    assert.deepEqual(calls(), fault === "cold" ? [] : [snapshotCall]);
    assert.equal(guard.receipt(permit.operation), null);
  });
}
test("AC02.1 Windows-MCP CR05 indented tree certifies the field independently of metadata", async (t) => {
  const { connect, bind, calls, api } = mcpLab(t, "indent", "read");
  const mcp = await connect();
  const { guard, permit } = bind();
  assert.equal(await mcp.execute(guard, permit), true);
  assert.deepEqual(calls(), [snapshotCall]);
  assert.equal(api.reconcile(permit.goal, guard.receipt(permit.operation)), true);
  assert.equal(api.deliver(), true);
  assert.equal(api.deliver(), false);
  mcp.close();
});
for (const fault of [
  "duplicateField",
  "neighbor",
  "wrongValue",
  "wrongHandle",
  "noField",
  "unscoped",
]) {
  test(`AC02.1 Windows-MCP CR05 ${fault} cannot certify a field or prepare Type`, async (t) => {
    const { connect, bind, calls, api } = mcpLab(t, fault, "read");
    const mcp = await connect();
    const { guard, permit } = bind();
    assert.equal(await mcp.execute(guard, permit), false);
    assert.equal(mcp.supports("write"), false);
    assert.equal(guard.receipt(permit.operation), null);
    assert.deepEqual(calls(), [snapshotCall]);
    assert.equal(api.view(permit.goal).effect, "unknown");
    assert.equal(api.deliver(), false);
  });
}
for (const fault of ["peer", "schema", "duplicate"]) {
  test(`AC01.1 Windows-MCP rejects ${fault} before reservation`, async (t) => {
    const { connect, calls } = mcpLab(t, fault);
    await assert.rejects(connect(), /negotiation failed/);
    assert.deepEqual(calls(), []);
  });
}
for (const fault of [
  "target",
  "region",
  "drift",
  "stop",
  "takeover",
  "no-proof",
  "conflict",
  "wrong-image",
  "timeout",
  "disconnect",
  "wrong-id",
  "error",
  "oversize",
]) {
  test(`AC02.3 Windows-MCP ${fault} never retries or delivers an uncertain effect`, async (t) => {
    const before = ["target", "region", "drift", "stop", "takeover"].includes(fault);
    const { connect, prepare, bind, api, calls } = mcpLab(
      t,
      fault,
      ["region", "wrong-image"].includes(fault) ? "capture" : "write",
    );
    const mcp = await connect();
    await prepare(mcp);
    const { guard, permit: p } = bind();
    assert.equal(await mcp.execute(guard, p), false);
    assert.equal(guard.receipt(p.operation), null);
    assert.equal(api.view(p.goal).effect, "unknown");
    assert.equal(api.deliver(), false);
    assert.equal(api.reserve(), null);
    if (!before) assert.equal(await (await connect()).execute(guard, p), false);
    const prior = p.task.action === "write" ? 1 : 0;
    assert.equal(calls().length, prior + (before ? 0 : 1));
  });
}
test("AC01.1 Windows-MCP refuses a substituted guard even with a real permit", async (t) => {
  const { connect, prepare, bind, calls, api } = mcpLab(t);
  const mcp = await connect();
  await prepare(mcp);
  const { permit } = bind();
  const fake = { use: (p, apply) => apply(p).completion };
  assert.equal(await mcp.execute(fake, permit), false);
  assert.deepEqual(calls(), [snapshotCall]);
  assert.equal(api.view(permit.goal).effect, "unknown");
});
test("AC02.2 Windows-MCP cancellation after the effect permits settlement only", async (t) => {
  const { connect, prepare, bind, calls, api } = mcpLab(t, "late-cancel");
  const mcp = await connect();
  await prepare(mcp);
  const { guard, permit: p } = bind();
  assert.equal(await mcp.execute(guard, p), true);
  const receipt = guard.receipt(p.operation);
  assert.ok(receipt);
  assert.equal(api.reconcile(p.goal, receipt), true);
  assert.equal(api.view(p.goal).state, "cancelled");
  assert.equal(api.view(p.goal).effect, "confirmed");
  assert.equal(api.deliver(), false);
  assert.equal(api.reserve(), null);
  assert.deepEqual(
    calls().map((call) => call.name),
    ["Snapshot", "Type"],
  );
});
