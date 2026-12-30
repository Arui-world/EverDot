import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fixture } from "./fixture.mjs";
import { keys, token } from "./private.mjs";
import { openTeam } from "../../dist/apps/server/src/team.js";
import {
  openControl,
  openMemoryControl,
  openBrowserControl,
} from "../../dist/apps/server/src/control.js";

function setup(t) {
  const { config, connections } = fixture(t);
  config.keys = keys();
  const connect = (init = false) => {
    const store = openTeam(config, init);
    connections.add(store.db);
    return store;
  };
  return { config, connect, store: connect(true) };
}
test("AC01.1 P6 collaboration rejects wrong installation, key, owner and legacy modes", (t) => {
  const { config, connect, store } = setup(t);
  assert.throws(() => connect(true));
  for (const open of [openControl, openMemoryControl, openBrowserControl])
    assert.throws(() => open(config));
  assert.throws(() => openTeam({ ...config, keys: keys() }));
  assert.throws(() => openTeam({ ...config, token: token() }));
  const old = fixture(t).config;
  old.keys = keys();
  openMemoryControl(old, true).db.close();
  assert.throws(() => openTeam(old));
  assert.throws(() => openTeam(old, true));
  assert.equal(connect().read().version, 0);
  writeFileSync(join(config.dir, ".collaboration-instance"), "x".repeat(36));
  assert.throws(() => store.read());
  assert.throws(() => connect());
});

test("AC01.2 P6 same names, stale writer and membership epochs survive reopen", (t) => {
  const { store, connect } = setup(t);
  const second = connect();
  const create = { action: "createDot", key: "a", version: 0, name: "same", role: "research" };
  const first = store.change(create);
  assert.equal(second.change({ ...create, key: "b" }), null);
  assert.equal(second.change({ ...create, name: "other" }), null);
  assert.equal(second.change(create).duplicate, true);
  second.change({ ...create, key: "b", version: 1 });
  const groups = [2, 3].map(
    (version) =>
      store.change({ action: "createGroup", key: String(version), version, name: "same" }).id,
  );
  const { db } = store;
  const sessions = db
    .prepare("SELECT private_session AS id FROM dot UNION SELECT session FROM room")
    .all();
  assert.equal(sessions.length, 4);
  assert.equal(db.prepare("SELECT DISTINCT memory_domain FROM dot").all().length, 2);
  const join = { action: "join", key: "same", dot: first.id, id: groups[0], version: 4 };
  assert.ok(store.change(join));
  assert.ok(second.change({ ...join, id: groups[1], version: 5 }));
  const remove = { ...join, key: "out", version: 6, action: "remove" };
  assert.ok(store.change(remove));
  assert.equal(second.change(join).duplicate, true);
  assert.equal(second.read().members.length, 1);
  assert.ok(store.change({ ...join, key: "back", version: 7 }));
  assert.equal(db.prepare("SELECT DISTINCT epoch FROM membership").all().length, 3);
  assert.deepEqual(
    connect()
      .read()
      .groups.map((g) => g.generation),
    [4, 2],
  );
  assert.ok(second.change({ action: "disable", id: first.id, key: "off", version: 8 }));
  assert.equal(store.change({ ...join, key: "again", version: 9 }), null);
  const final = connect().read();
  assert.deepEqual(
    final.groups.map((g) => g.generation),
    [5, 3],
  );
  assert.deepEqual(final.members, []);
  assert.equal(final.version, 9);
  assert.equal(db.prepare("SELECT count(*) AS n FROM team_event").get().n, 9);
});

test(
  "AC05.1 P6 local HTTP requires owner, exact origin and closed commands",
  { timeout: 15000 },
  async (t) => {
    const { config, store } = setup(t);
    store.db.close();
    const child = fork("dist/apps/server/src/main.js", [], {
      silent: true,
      env: {
        ...process.env,
        EVERDOT_MODE: "collaboration",
        EVERDOT_DATA: config.dir,
        EVERDOT_TOKEN: config.token,
        EVERDOT_KEYS: JSON.stringify(config.keys),
        EVERDOT_PORT: "0",
        EVERDOT_MODEL: "local",
      },
    });
    try {
      const [info] = await Promise.race([
        once(child, "message"),
        once(child, "exit").then(() => {
          throw Error("startup failed");
        }),
      ]);
      const origin = `http://127.0.0.1:${info.port}`;
      const url = `${origin}/team`;
      const headers = {
        origin,
        authorization: `Bearer ${config.token}`,
        "content-type": "application/json",
      };
      const post = (body, extra = {}) =>
        fetch(url, { method: "POST", headers: { ...headers, ...extra }, body });
      assert.equal((await fetch(origin)).status, 200);
      assert.equal((await fetch(url)).status, 401);
      const create = { action: "createGroup", name: "sample", key: "k", version: 0 };
      const body = JSON.stringify(create);
      assert.equal((await post(body, { origin: "https://example.invalid" })).status, 403);
      assert.equal((await post(body, { origin: "" })).status, 403);
      assert.equal((await post(body, { authorization: "Bearer invalid" })).status, 401);
      for (const invalid of [
        body.replace("{", '{"key":"b",'),
        JSON.stringify({ ...create, actor: "a" }),
        JSON.stringify({ ...create, name: " " }),
        JSON.stringify({ ...create, version: -1 }),
        JSON.stringify({ ...create, action: "approve" }),
      ])
        assert.equal((await post(invalid)).status, 400);
      assert.equal((await post(body)).status, 201);
      assert.equal((await post(body)).status, 200);
      assert.equal((await post(JSON.stringify({ ...create, name: "changed" }))).status, 409);
      const state = await (await fetch(url, { headers })).json();
      assert.equal(state.groups.length, 1);
      assert.equal(state.groups[0].name, "sample");
      assert.equal((await fetch(`${origin}/messages`, { headers })).status, 404);
    } finally {
      if (child.exitCode === null) {
        const exited = once(child, "exit");
        child.send("stop");
        await exited;
      }
    }
  },
);
