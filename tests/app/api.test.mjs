import test from "node:test";
import assert from "node:assert/strict";
import { createApi } from "../../dist/apps/server/src/api.js";
import { fixture, request } from "./fixture.mjs";
const input = { key: "msg1", text: "private" };

test("AC02.1 competing inserts meet a live SQLite writer, retry only after commit", async (t) => {
  const { config, connections } = fixture(t);
  const observed = [],
    busy = [];
  const peer = createApi(config, () => observed.push("peer"));
  connections.add(peer.control.db);
  const first = createApi(config, () => observed.push(peer.control.read().length));
  connections.add(first.control.db);
  peer.control.db.exec("PRAGMA busy_timeout=0");
  const changed = { ...input, text: "different" };
  // Stop the first connection inside its transaction, after insertion but before COMMIT.
  first.control.db.function("compete", () => {
    for (const msg of [input, changed]) {
      try {
        peer.control.accept(msg);
      } catch (e) {
        busy.push(e.errcode);
      }
    }
    return 0;
  });
  first.control.db.exec(
    "CREATE TEMP TRIGGER race AFTER INSERT ON event BEGIN SELECT compete(); END",
  );
  const accepted = await request(first.app, config, input);
  assert.equal(accepted.status, 202);
  assert.deepEqual(busy, [5, 5]);
  assert.deepEqual(observed, [1]);
  assert.equal(
    (await (await request(peer.app, config, input)).json()).id,
    (await accepted.json()).id,
  );
  assert.equal((await request(peer.app, config, changed)).status, 409);
  assert.equal(peer.control.read().length, 1);
  assert.equal((await request(peer.app, config, { ...input, key: "another" })).status, 202);
  assert.deepEqual(observed, [1, "peer"]);
  assert.equal(first.control.read().length, 2);
});

test("AC04.1 lost wake cannot invalidate an accepted request", async (t) => {
  for (const wake of [
    () => {
      throw Error("missed");
    },
    async () => {
      throw Error("missed");
    },
  ]) {
    const { config, connections } = fixture(t);
    const { app, control } = createApi(config, wake);
    connections.add(control.db);
    assert.equal((await request(app, config, input)).status, 202);
    assert.equal(control.read()[0].state, "pending");
  }
});

test("AC02.1 commit precedes wake, two connections deduplicate and reject conflicts", async (t) => {
  const { config, connections } = fixture(t);
  let wakes = 0;
  const { app, control } = createApi(config, () => {
    wakes++;
  });
  connections.add(control.db);
  const peer = createApi(config, () => {
    wakes++;
  });
  connections.add(peer.control.db);
  const results = await Promise.all([app, peer.app].map((a) => request(a, config, input)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 202]);
  const [a, b] = await Promise.all(results.map((r) => r.json()));
  assert.equal(a.id, b.id);
  assert.equal((await request(app, config, { ...input, text: "changed" })).status, 409);
  assert.equal(control.read()[0].input, input.text);
  const session = control.session;
  control.db.close();
  peer.control.db.close();
  const again = createApi(config, () => {
    wakes++;
  });
  connections.add(again.control.db);
  assert.equal(again.control.session, session);
  assert.equal((await (await request(again.app, config, input)).json()).id, a.id);
  assert.equal(wakes, 1);
  assert.equal((await request(again.app, config, undefined, `/messages/${a.id}`)).status, 200);
});

test("AC01.3 deny foreign targets, revoked access and binding changes", async (t) => {
  const { config, connections } = fixture(t);
  const { app, control } = createApi(config, () => {});
  connections.add(control.db);
  assert.equal((await app.request("/messages")).status, 401);
  assert.equal((await request(app, { ...config, token: "wrong" }, input)).status, 401);
  assert.equal((await request(app, config, { ...input, dot: "other" })).status, 400);
  assert.equal(control.read().length, 0);
  assert.equal((await request(app, config, input)).status, 202);
  assert.equal((await request(app, config, undefined, "/messages/foreign")).status, 404);
  for (const field of ["token", "principal", "chat", "dot"])
    assert.throws(
      () => createApi({ ...config, [field]: `${config[field]}x` }, () => {}),
      /mismatch/,
    );
  control.db.exec("UPDATE binding SET enabled=0");
  assert.equal((await request(app, config)).status, 401);
  assert.equal((await request(app, config, input)).status, 401);
  assert.equal(control.accept(input), null);
  assert.equal(control.read(), null);
});

test("AC01.1 reject unknown versions, rollback failures and redact errors", async (t) => {
  const { config, connections } = fixture(t);
  assert.throws(() => createApi({ ...config, token: "" }, () => {}));
  const { app, control } = createApi(config, () => assert.fail());
  connections.add(control.db);
  control.db.exec(
    "CREATE TRIGGER stop BEFORE INSERT ON event BEGIN SELECT RAISE(ABORT, 'private'); END",
  );
  const failed = await request(app, config, input);
  assert.equal(failed.status, 503);
  assert.equal((await failed.text()).includes(input.text), false);
  assert.equal(control.read().length, 0);
  control.db.exec("PRAGMA user_version=99");
  assert.throws(() => createApi(config, () => {}), /Incompatible/);
  assert.equal(control.db.prepare("PRAGMA user_version").get().user_version, 99);
});
