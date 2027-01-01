import { generateKeyPairSync, sign } from "node:crypto";
import { backup } from "node:sqlite";
import { join } from "node:path";
import { devices } from "../../dist/packages/worker/src/devices.js";
import { deviceMessage } from "../../dist/packages/core/src/device.js";
import { targetOf, checkedEffect } from "../../dist/packages/runtime/src/device.js";
import { trustedClients } from "../../dist/apps/server/src/trusted-clients.js";
import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { keys } from "./private.mjs";
import { deviceStore } from "../../dist/apps/server/src/control.js";
import { loginWeb } from "../../dist/apps/server/src/login-web.js";
import { deviceWeb } from "../../dist/apps/server/src/device-web.js";
import { lifetime } from "../../dist/apps/server/src/trusted-clients.js";
import { hash } from "../../dist/packages/evidence/src/vault.js";

const origin = "https://device.everdot.test:8443";
const target = {
  application: "app",
  process: "one",
  window: "window",
  control: "field",
  snapshot: hash("frame"),
  device: "desk",
  pairing: 1,
};
function setup(t, real = false) {
  const { config, connections } = fixture(t);
  config.keys = keys();
  const store = deviceStore(config, true);
  connections.add(store.db);
  let now = Date.now(),
    generation = 1,
    allowed = true,
    exclusive = true;
  const host = {
    instance: store.session,
    principal: config.principal,
    origin,
    generation,
    current: (db) => db.isTransaction && generation === 1,
    exclusive: (o) => exclusive && o === origin,
    owner: () => allowed,
  };
  const api = loginWeb(store, target, host, true, real ? Date.now : () => now);
  function restart(next = 1) {
    generation = next;
    const other = deviceStore(config, false);
    connections.add(other.db);
    return loginWeb(
      other,
      target,
      { ...host, generation: next, current: (db) => db.isTransaction && next === generation },
      false,
      () => now,
    );
  }
  async function send(path, body, auth = {}, overrides = {}, app = api.app) {
    const headers = {
      host: new URL(origin).host,
      origin,
      "content-type": "application/json",
      "x-everdot-client": "v1",
      ...auth,
      ...overrides,
    };
    const r = await app.request(origin + path, {
      method: body ? "POST" : "GET",
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(r.headers.get("cache-control"), "no-store");
    return { status: r.status, body: (await r.json()).result, cookies: r.headers.getSetCookie() };
  }
  async function request(kind = "web") {
    const r = await send("/login/request", { kind });
    assert.equal(r.status, 200);
    assert.equal(r.body.proof, undefined);
    assert.equal(r.body.instance, store.session);
    const [cookie] = r.cookies;
    assert.match(cookie, /HttpOnly; Secure; SameSite=Strict; Max-Age=120$/);
    return { ...r.body, auth: { cookie: cookie.split(";")[0] } };
  }
  async function login(kind) {
    const req = await request(kind);
    assert.equal(api.owner.decide(req.id, req.code, true), true);
    const r = await send("/login/exchange", { id: req.id }, req.auth);
    assert.deepEqual(r.body, { state: "used" });
    assert.match(r.cookies[0], /HttpOnly; Secure; SameSite=Strict; Max-Age=2592000$/);
    const cookie = r.cookies[0].split(";")[0];
    const status = await send("/login", undefined, { cookie });
    assert.equal(status.body.context, req.id);
    return { cookie, "x-login-context": req.id, "x-login-csrf": status.body.csrf };
  }
  return {
    api,
    host,
    store,
    config,
    connections,
    request,
    login,
    send,
    restart,
    advance: (ms) => {
      now += ms;
    },
    owner: (value) => {
      allowed = value;
    },
    exclusive: (value) => {
      exclusive = value;
    },
  };
}

test("AC04.1 only the OS owner can approve a chosen request, once, for its applicant", async (t) => {
  const f = setup(t);
  const [a, b] = await Promise.all([f.request(), f.request("pwa")]);
  const exchange = (req, auth = req.auth) => f.send("/login/exchange", { id: req.id }, auth);
  assert.equal((await exchange(a)).status, 401);
  assert.equal(f.api.owner.pending().requests.length, 2);
  f.owner(false);
  assert.throws(() => f.api.owner.pending());
  assert.equal(f.api.owner.decide(b.id, b.code, true), false);
  f.owner(true);
  assert.equal(f.api.owner.decide(b.id, "invalid", true), false);
  assert.equal(f.api.owner.decide(b.id, b.code, true), true);
  assert.equal(f.api.owner.decide(b.id, b.code, true), false);
  assert.equal((await exchange(b, a.auth)).status, 401);
  const results = await Promise.all([exchange(b), exchange(b)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]);
  const status = await f.send("/login/status", { id: b.id }, b.auth);
  assert.deepEqual(status.body, { state: "used" });
  assert.equal(status.cookies.length, 0);
  assert.equal(f.api.owner.decide(a.id, a.code, false), true);
  assert.equal((await exchange(a)).status, 401);
  const c = await f.request();
  assert.equal((await f.send("/login/cancel", { id: c.id }, c.auth)).body.state, "cancelled");
  assert.equal(f.api.owner.decide(c.id, c.code, true), false);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM login_client").get().n, 1);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM device").get().n, 0);
});

test("AC04.1 failed audit or repeated initialization cannot issue trust", async (t) => {
  const f = setup(t);
  assert.throws(() => loginWeb(f.store, target, f.host, true));
  const req = await f.request();
  f.api.owner.decide(req.id, req.code, true);
  f.store.db.exec(
    "CREATE TRIGGER blocked BEFORE INSERT ON login_audit BEGIN SELECT RAISE(ABORT,'test'); END",
  );
  const r = await f.send("/login/exchange", { id: req.id }, req.auth);
  assert.equal(r.status, 503);
  assert.equal(r.cookies.length, 0);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM login_client").get().n, 0);
});

test("AC04.2 status persists on restart but host, instance, entry and proof never substitute", async (t) => {
  const f = setup(t);
  const auth = await f.login();
  const read = (headers, app) => f.send("/tasks", undefined, auth, headers, app);
  assert.equal((await read({}, f.restart().app)).status, 200);
  for (const headers of [
    { origin: "https://other.test" },
    { host: "device.everdot.test:8444" },
    { "sec-fetch-site": "cross-site" },
    { "x-everdot-client": "" },
    { authorization: `Bearer ${f.config.token}` },
  ])
    assert.equal((await read(headers)).status, 403);
  assert.equal((await read({ "x-login-context": "other" })).status, 401);
  assert.equal((await read({ cookie: "" })).status, 401);
  assert.notEqual((await read({ cookie: `${auth.cookie}; ${auth.cookie}` })).status, 200);
  const other = setup(t);
  assert.equal((await read({}, other.api.app)).status, 401);
  assert.throws(() => loginWeb(f.store, target, { ...f.host, instance: other.store.session }));
  assert.throws(() => loginWeb(f.store, target, { ...f.host, origin: "https://127.0.0.1" }));
  const legacy = deviceWeb(f.config, target);
  f.connections.add(legacy.control.db);
  const headers = { host: "127.0.0.1", authorization: `Bearer ${f.config.token}` };
  assert.equal((await legacy.app.request("http://127.0.0.1/tasks", { headers })).status, 200);
  assert.equal(
    (await legacy.app.request("http://127.0.0.1/tasks", { headers: { ...headers, ...auth } }))
      .status,
    401,
  );
  f.exclusive(false);
  assert.equal((await read({})).status, 503);
  assert.equal((await f.send("/tasks", {}, auth)).status, 503);
  assert.throws(() => f.restart());
});

test("AC04.4 restoring an earlier database cannot restore a later revoked client", async (t) => {
  const f = setup(t, true);
  const a = await f.login(),
    b = await f.login("pwa");
  const copy = fixture(t);
  await backup(f.store.db, join(copy.config.dir, "control.db"));
  assert.equal((await f.send("/login/revoke", { id: a["x-login-context"] }, b)).status, 200);
  f.store.db.close();
  const restored = deviceStore({ ...f.config, dir: copy.config.dir }, false);
  copy.connections.add(restored.db);
  assert.equal(
    restored.db.prepare("SELECT count(*) n FROM login_client WHERE state='active'").get().n,
    2,
  );
  const newHost = {
    ...f.host,
    generation: 2,
    current: (db) => db === restored.db && db.isTransaction,
  };
  const next = loginWeb(restored, target, newHost);
  for (const old of [a, b])
    assert.equal((await f.send("/login", undefined, old, {}, next.app)).status, 401);
  assert.equal((await f.send("/login/request", { kind: "web" }, {}, {}, next.app)).status, 200);
  assert.throws(() => loginWeb(restored, target, f.host));
});

test("AC04.4 list, logout and revocation isolate clients and do not disclose secrets", async (t) => {
  const f = setup(t),
    a = await f.login(),
    b = await f.login("electron");
  const list = async (auth) => f.send("/login/clients", undefined, auth);
  const clients = (await list(a)).body;
  assert.equal(clients.length, 2);
  assert.equal(clients.find((row) => row.current).id, a["x-login-context"]);
  assert.deepEqual(Object.keys(clients[0]).sort(), [
    "current",
    "expires",
    "id",
    "kind",
    "last",
    "state",
  ]);
  const audit = JSON.stringify(f.store.db.prepare("SELECT * FROM login_audit").all());
  for (const token of [a.cookie.split("=")[1], a["x-login-csrf"], f.config.token]) {
    assert.ok(!audit.includes(token));
    assert.ok(!JSON.stringify(clients).includes(token));
  }
  const revoke = (headers) => f.send("/login/revoke", { id: b["x-login-context"] }, a, headers);
  assert.equal((await revoke({ "x-login-csrf": "wrong" })).status, 401);
  assert.equal((await revoke({ origin: "https://other.test" })).status, 403);
  assert.equal((await list(b)).status, 200);
  assert.equal((await revoke()).status, 200);
  assert.equal((await revoke()).status, 200);
  assert.equal((await list(b)).status, 401);
  assert.equal((await f.send("/login/activity", {}, b)).status, 401);
  assert.equal((await list(a)).body.find((row) => !row.current).state, "revoked");
  assert.match((await f.send("/login/logout", {}, a)).cookies[0], /Max-Age=0$/);
  assert.equal((await list(a)).status, 401);
  const fresh = await f.login();
  assert.notEqual(fresh["x-login-context"], a["x-login-context"]);
  assert.equal((await list({ ...a, cookie: fresh.cookie })).status, 401);
});

test("AC04.4 request expiry, idle cutoff and clock rollback survive a fresh connection", async (t) => {
  const f = setup(t),
    a = await f.login(),
    req = await f.request();
  f.api.owner.decide(req.id, req.code, true);
  f.advance(lifetime.request);
  assert.equal((await f.send("/login/exchange", { id: req.id }, req.auth)).status, 401);
  f.advance(lifetime.idle - lifetime.request - 1);
  assert.equal((await f.send("/login", undefined, a)).status, 200);
  f.advance(1);
  assert.equal((await f.send("/login/activity", {}, a)).status, 401);
  const reopened = f.restart();
  f.advance(-100);
  assert.equal((await f.send("/tasks", undefined, a, {}, reopened.app)).status, 503);
  f.advance(100);
  assert.equal((await f.send("/tasks", undefined, a, {}, reopened.app)).status, 401);
});

test("AC04.4 explicit activity cannot extend absolute deadline or survive host recovery", async (t) => {
  const f = setup(t),
    a = await f.login();
  for (let i = 0; i < 4; i++) {
    f.advance(6 * 86400000);
    assert.equal((await f.send("/login/activity", {}, a)).status, 200);
  }
  f.advance(6 * 86400000);
  assert.equal((await f.send("/login/activity", {}, a)).status, 401);
  const b = await f.login();
  const pending = await f.request();
  const recovered = f.restart(2);
  assert.equal((await f.send("/login", undefined, b)).status, 503);
  assert.equal((await f.send("/login", undefined, b, {}, recovered.app)).status, 401);
  assert.equal(recovered.owner.decide(pending.id, pending.code, true), false);
  assert.throws(() => f.restart(1));
});

test("AC04.4 request rate limit and owner recovery keep stale grants closed", async (t) => {
  const f = setup(t),
    a = await f.login();
  for (let i = 1; i < 20; i++) await f.request();
  assert.equal((await f.send("/login/request", { kind: "web" })).status, 401);
  f.api.owner.reset();
  assert.equal(f.api.owner.pending().requests.length, 0);
  assert.equal((await f.send("/login", undefined, a)).status, 401);
  f.advance(60000);
  assert.equal((await f.send("/login/request", { kind: "web" })).status, 200);
});

test("AC04.5 revoke before approval, logout during unknown, finish the original Goal exactly once", async (t) => {
  const f = setup(t, true),
    a = await f.login(),
    b = await f.login("pwa");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const signed = (msg) => sign(null, Buffer.from(msg), privateKey).toString("base64");
  let record;
  const api = devices(f.store, () => ({ record }));
  function link(kind) {
    const { nonce, message } = api.challenge(kind, "desk");
    return api.finish(nonce, key, signed(message), hash(key));
  }
  link("pair");
  const task = {
    ...target,
    key: "only",
    action: "write",
    text: "synthetic",
    expires: Date.now() + 60000,
  };
  const { goal } = (await f.send("/tasks", task, a)).body;
  const current = api.view(goal);
  assert.equal(current.state, "waiting_approval");
  const approve = {
    key: "cmd",
    action: "approve",
    goal,
    revision: current.revision,
    digest: current.digest,
  };
  assert.equal((await f.send("/login/revoke", { id: a["x-login-context"] }, b)).status, 200);
  assert.equal((await f.send("/tasks", approve, a)).status, 401);
  assert.equal((await f.send("/tasks", undefined, a)).body, undefined);
  assert.equal((await f.send("/tasks", { ...approve, digest: hash("wrong") }, b)).status, 409);
  assert.deepEqual(api.view(goal), current);
  assert.equal((await f.send("/tasks", approve, b)).status, 200);
  link("connect");
  const p = api.reserve();
  assert.equal(p.goal, goal);
  assert.equal(api.redeem(goal, p.connection, signed(deviceMessage("redeem", p, ""))), true);
  assert.equal((await f.send("/login/logout", {}, b)).status, 200);
  assert.equal(api.view(goal).effect, "unknown");
  assert.equal(api.reserve(), null);
  assert.equal(api.deliver(), false);
  record = {
    target: targetOf(p),
    operation: p.operation,
    digest: p.digest,
    count: 1,
    result: "applied",
    content: hash(task.text),
  };
  const receipt = signed(deviceMessage("receipt", p, checkedEffect(p, record)));
  assert.equal(api.reconcile(goal, receipt), true);
  assert.equal(api.reconcile(goal, receipt), false);
  assert.equal(api.deliver(), true);
  assert.equal(api.deliver(), false);
  const fresh = await f.login();
  const result = (await f.send("/tasks", undefined, fresh)).body;
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].goal, goal);
  assert.equal(result.tasks[0].delivered, true);
  f.store.db.exec("UPDATE binding SET enabled=0");
  assert.notEqual((await f.send("/tasks", undefined, fresh)).status, 200);
});

test("AC04.6 deadline crossed before final access rolls back mutation and persists expiration", async (t) => {
  const f = setup(t),
    a = await f.login();
  let now = Number(f.store.db.prepare("SELECT last FROM login_client").get().last);
  const login = trustedClients(f.store, f.host, false, () => now);
  const proof = {
    token: a.cookie.split("=")[1],
    context: a["x-login-context"],
    csrf: a["x-login-csrf"],
  };
  f.store.db.exec("CREATE TABLE effects(n INTEGER)");
  const result = login.access(proof, "write", () => {
    f.store.db.exec("INSERT INTO effects VALUES(1)");
    now += lifetime.idle;
    return "not released";
  });
  assert.equal(result, null);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM effects").get().n, 0);
  assert.equal(f.store.db.prepare("SELECT state FROM login_client").get().state, "expired");
  assert.equal(login.status(proof), null);
});

import { loginClient } from "../../dist/apps/server/src/login-client.js";

function view(t) {
  let now = 0,
    rendered = "",
    response;
  const saved = new Map();
  const storage = {
    getItem: (k) => saved.get(k) ?? null,
    setItem: (k, v) => saved.set(k, v),
    removeItem: (k) => saved.delete(k),
  };
  const status = () => Response.json({ result: { context: "client", csrf: "synthetic" } });
  const calls = [];
  function open() {
    const client = loginClient(
      () => {
        rendered = "";
      },
      storage,
      async (path) => {
        calls.push(path);
        return response ? response(path) : status();
      },
      () => now,
    );
    t.after(client.lock);
    return client;
  }
  const client = open();
  return {
    client,
    open,
    status,
    calls,
    saved,
    advance: (ms) => {
      now += ms;
    },
    read: () => rendered,
    send: (fn) => {
      response = fn;
    },
    load: () =>
      client.protectedCall("/tasks", undefined, (value) => {
        rendered = value;
      }),
  };
}

test("AC04.6 SR04 notice during decode or before response prevents any stale render", async (t) => {
  const f = view(t);
  assert.ok(await f.client.recheck());
  f.send(() => Response.json({ result: "visible" }));
  assert.ok(await f.load());
  assert.equal(f.read(), "visible");
  const wait = Promise.withResolvers(),
    decoding = Promise.withResolvers();
  f.send(() => ({
    ok: true,
    json: () => {
      decoding.resolve();
      return wait.promise;
    },
  }));
  const inFlight = f.load();
  await decoding.promise;
  f.client.lock();
  assert.equal(f.read(), "");
  f.send(f.status);
  assert.ok(await f.client.recheck());
  wait.resolve({ result: "stale" });
  assert.equal(await inFlight, false);
  assert.equal(f.read(), "");
  f.send(() => new Response(null, { status: 401 }));
  assert.equal(await f.load(), false);
  assert.equal(f.client.valid(), false);
});

test("AC04.6 SR04 no notification, old rechecks and late business responses cannot extend visibility", async (t) => {
  const f = view(t);
  assert.ok(await f.client.recheck());
  const wait = Promise.withResolvers();
  f.send(() => wait.promise);
  const old = f.client.recheck();
  f.advance(1000);
  f.send(f.status);
  assert.ok(await f.client.recheck());
  f.advance(59999);
  wait.resolve(f.status());
  assert.equal(await old, false);
  assert.ok(f.client.valid());
  const late = Promise.withResolvers();
  f.send(() => late.promise);
  const business = f.load();
  const stale = f.client.recheck();
  f.advance(1);
  late.resolve(f.status());
  assert.equal(await business, false);
  assert.equal(await stale, false);
  assert.equal(f.client.valid(), false);
  assert.equal(f.read(), "");
});

test("AC04.4 offline logout survives restart and only completes the original logout", async (t) => {
  const f = view(t);
  assert.ok(await f.client.recheck());
  f.send(() => {
    throw Error("offline");
  });
  assert.equal(await f.client.logout(), false);
  assert.deepEqual([...f.saved.values()], ["client"]);
  assert.equal(await f.load(), false);
  const restarted = f.open();
  f.send(f.status);
  assert.equal(await restarted.recheck(), false);
  assert.equal(restarted.valid(), false);
  assert.deepEqual(f.calls, ["/login", "/login/logout", "/login", "/login/logout"]);
  assert.equal(f.saved.size, 0);
});

test("AC04.4 offline lock before logout persists intent until server denial", async (t) => {
  const f = view(t);
  assert.ok(await f.client.recheck());
  f.client.lock();
  assert.equal(await f.client.logout(), false);
  assert.deepEqual([...f.saved.values()], ["client"]);
  const restarted = f.open();
  f.send(() => new Response(null, { status: 401 }));
  assert.equal(await restarted.recheck(), false);
  assert.equal(f.saved.size, 0);
  assert.equal(restarted.valid(), false);
});

test("AC04.5 GET does not mutate an expired Goal or expose its old approval card", async (t) => {
  const f = setup(t),
    auth = await f.login();
  const now = Date.now() + 500;
  const api = devices(
    f.store,
    () => undefined,
    () => now,
  );
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const { nonce, message } = api.challenge("pair", "desk");
  api.finish(
    nonce,
    key,
    sign(null, Buffer.from(message), privateKey).toString("base64"),
    hash(key),
  );
  const id = api.create({
    ...target,
    key: "due",
    action: "write",
    text: "synthetic",
    expires: now + 1000,
  });
  const record = () => f.store.db.prepare("SELECT state,revision FROM goal WHERE id=?").get(id);
  const before = record();
  f.advance(60000);
  const r = await f.send("/tasks", undefined, auth);
  assert.equal(r.status, 200);
  assert.equal(r.body.tasks[0].card, undefined);
  assert.deepEqual(record(), before);
});
