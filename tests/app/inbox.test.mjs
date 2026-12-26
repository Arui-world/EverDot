import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { fixture } from "./fixture.mjs";
import { openControl } from "../../dist/apps/server/src/control.js";
import { scanner, consumer } from "../../dist/packages/worker/src/inbox.js";

for (const cause of ["observed expiry", "elapsed time"])
  test(`AC03.1 wall clock rollback after ${cause} never revives a lease`, (t) => {
    const { config, connections } = fixture(t);
    const store = openControl(config);
    connections.add(store.db);
    let wall = 100,
      elapsed = 0;
    const w = consumer(
      store,
      () => wall,
      () => elapsed,
    );
    store.accept({ key: "one", text: "a" });
    const job = w.claim();
    if (cause === "observed expiry") {
      wall = 15100;
      assert.equal(w.current(job), false);
    } else elapsed = 15000;
    wall = 15099;
    assert.equal(w.current(job), false);
    assert.equal(w.renew(job), false);
    assert.equal(
      w.settle(job, "failed", "stale", () => assert.fail()),
      false,
    );
    wall = 15100;
    const fresh = w.claim();
    assert.equal(fresh.epoch, job.epoch + 1);
    assert.equal(w.current(job), false);
    assert.equal(w.current(fresh), true);
  });

test("AC03.1 expiry in release SQL rolls back writes and retires the token", (t) => {
  const { config, connections } = fixture(t);
  const store = openControl(config);
  connections.add(store.db);
  const times = [100, 15099, 15099, 15100];
  let wall = 15099;
  const w = consumer(
    store,
    () => times.shift() ?? wall,
    () => 0,
  );
  store.accept({ key: "one", text: "a" });
  const job = w.claim();
  assert.throws(
    () => w.settle(job, "failed", "test", () => store.db.exec("UPDATE event SET duplicates=1")),
    /ownership lost/,
  );
  assert.equal(times.length, 0);
  assert.equal(store.db.prepare("SELECT duplicates FROM event").get().duplicates, 0);
  assert.equal(store.read()[0].state, "claimed");
  assert.equal(w.current(job), false);
  assert.equal(w.renew(job), false);
  assert.equal(
    w.settle(job, "failed", "test", () => assert.fail()),
    false,
  );
  wall = 15100;
  const fresh = w.claim();
  assert.equal(fresh.id, job.id);
  assert.equal(fresh.epoch, job.epoch + 1);
  assert.equal(
    w.settle(fresh, "failed", "test", () => {}),
    true,
  );
});

async function child(config) {
  const p = fork(new URL("./consumer.mjs", import.meta.url), [], { execArgv: [] });
  const exit = once(p, "exit");
  async function ask(op, time) {
    const got = once(p, "message", { signal: AbortSignal.timeout(6000) });
    p.send({ op, time, config: op === "open" ? config : undefined });
    return (await got)[0];
  }
  try {
    assert.equal(await ask("open"), "ready");
  } catch (e) {
    p.kill();
    throw e;
  }
  return {
    ask,
    async kill() {
      p.kill("SIGKILL");
      assert.equal((await exit)[1], "SIGKILL");
    },
    async close() {
      if (p.connected) p.send({ op: "stop" });
      assert.equal((await exit)[0], 0);
    },
  };
}
for (const after of ["insert", "claim"])
  test(`AC04.1 SIGKILL after ${after} recovers same key`, async (t) => {
    const { config, connections } = fixture(t);
    const p = await child(config);
    let id;
    try {
      id = await p.ask("insert", 101);
      if (after === "claim") assert.equal(await p.ask("claim", 102), id);
    } finally {
      await p.kill();
    }
    const reopened = openControl(config);
    connections.add(reopened.db);
    const w = consumer(reopened, () => 15102);
    const job = w.claim();
    assert.equal(job.id, id);
    assert.equal(
      w.settle(job, "failed", "test", () => {}),
      true,
    );
    assert.equal(reopened.read().length, 1);
  });
for (const win of [0, 1])
  test(`AC03.1 process ${win} wins, live loser cannot take second event`, async (t) => {
    const { config, connections } = fixture(t);
    const store = openControl(config);
    connections.add(store.db);
    const one = store.accept({ key: "one", text: "a" });
    const workers = [];
    try {
      workers.push(await child(config));
      workers.push(await child(config));
      const a = workers[win].ask,
        b = workers[1 - win].ask;
      assert.equal(await a("claim", 100), one.id);
      const two = store.accept({ key: "two", text: "b" });
      assert.equal(await b("claim", 101), null);
      assert.equal(await a("renew", 110), true);
      assert.equal(await b("claim", 15100), null);
      assert.deepEqual(
        store.read().map((x) => x.state),
        ["claimed", "pending"],
      );
      assert.equal(await b("claim", 15110), one.id);
      assert.equal(await a("renew", 15111), false);
      assert.equal(await a("finish", 15111), false);
      assert.equal(await b("finish", 15111), true);
      assert.equal(await b("claim", 15112), two.id);
      assert.equal(await b("finish", 15113), true);
      assert.deepEqual(
        store.read().map((x) => x.state),
        ["failed", "failed"],
      );
      assert.deepEqual(
        store.db
          .prepare("SELECT event FROM run ORDER BY started")
          .all()
          .map((x) => x.event),
        [one.id, one.id, two.id],
      );
    } finally {
      await Promise.all(workers.map((w) => w.close()));
    }
  });

test("AC04.1 startup scan, idle return and hints during work", async (t) => {
  const { config, connections } = fixture(t);
  const store = openControl(config);
  connections.add(store.db);
  const w = consumer(store);
  store.accept({ key: "one", text: "a" });
  let passes = 0;
  const s = scanner(async () => {
    passes++;
    const job = w.claim();
    if (job) w.settle(job, "failed", "test", () => {});
    if (passes === 1) {
      store.accept({ key: "two", text: "b" });
      s.wake();
    }
  });
  try {
    await setImmediate();
    assert.equal(passes, 2);
    assert.deepEqual(
      store.read().map((r) => r.state),
      ["failed", "failed"],
    );
    assert.equal(w.claim(), null);
    store.accept({ key: "third", text: "c" });
    store.db.exec("UPDATE binding SET enabled=0");
    assert.equal(w.claim(), null);
  } finally {
    await s.stop();
  }
});
