import test from "node:test";
import assert from "node:assert/strict";
import { openControl } from "../../dist/apps/server/src/control.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { fixture } from "./fixture.mjs";
import { crash } from "./crash.mjs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

test("AC04.2 unreadable Session pauses the queue without a model call", async (t) => {
  const { store, config } = setup(t);
  writeFileSync(join(config.dir, `${store.session}.sqlite`), "invalid database");
  const w = consumer(store);
  await assert.rejects(execute(store, w, w.claim(), { publish: () => assert.fail() }));
  assert.equal(store.read()[0].state, "review");
  assert.equal(store.read()[0].error, "session_unavailable");
  assert.equal(store.db.prepare("SELECT count(*) n FROM attempt").get().n, 0);
  assert.equal(w.claim(), null);
});

function setup(t) {
  const { config, connections } = fixture(t);
  const store = openControl(config);
  connections.add(store.db);
  const accepted = store.accept({ key: "first", text: "hello" });
  return { store, config, accepted };
}
for (const stage of ["submitted", "model", "returned", "settled"])
  test(`AC04.1 recover SDK after ${stage} using the original request`, async (t) => {
    const { store, config, accepted } = setup(t);
    const before = await crash(config, stage, 100);
    assert.equal(before.id, accepted.id);
    const { db } = store;
    const old = db.prepare("SELECT submission FROM event").get().submission;
    if (stage === "submitted") assert.equal(old, null);
    if (stage === "settled") assert.ok(old);
    const w = consumer(store, () => 15100);
    const job = w.claim();
    let published = 0,
      called = 0;
    assert.equal(
      await execute(store, w, job, {
        respond: async (_, turn) => {
          called++;
          assert.equal(turn, 1);
          return "ok";
        },
        publish: (answer) => {
          assert.equal(answer, "ok");
          published++;
        },
      }),
      true,
    );
    assert.equal(published, 1);
    const saved = db.prepare("SELECT submission,task,state FROM event").get();
    assert.ok(saved.submission && saved.task);
    if (old) assert.equal(saved.submission, old);
    assert.equal(saved.state, "done");
    assert.equal(called, stage === "settled" ? 0 : 1);
    const attempts = db.prepare("SELECT state,reason FROM attempt ORDER BY id").all();
    assert.equal(attempts.length, before.calls + called);
    if (stage === "model") {
      assert.equal(before.calls, 1);
      assert.equal(attempts[0].state, "interrupted");
      assert.equal(attempts[1].reason, "recovery");
    }
  });

test("AC04.2 two interrupted local attempts exhaust the budget", async (t) => {
  const { store, config } = setup(t);
  for (const time of [100, 15100]) assert.equal((await crash(config, "model", time)).calls, 1);
  const w = consumer(store, () => 30100);
  let calls = 0;
  await execute(store, w, w.claim(), {
    respond: async () => {
      calls++;
      return "x";
    },
    publish: () => assert.fail(),
  });
  assert.equal(calls, 0);
  assert.equal(store.read()[0].state, "failed");
  assert.equal(store.read()[0].error, "budget_exhausted");
});
for (const mode of ["timeout", "error", "tool", "revoked"])
  test(`AC04.2 ${mode} cannot produce a successful delivery`, async (t) => {
    const { store } = setup(t);
    const w = consumer(store);
    const run = execute(store, w, w.claim(), {
      respond: async () => {
        if (mode === "timeout") return new Promise(() => {});
        if (mode === "revoked") {
          store.db.exec("UPDATE binding SET enabled=0");
          return "hidden";
        }
        if (mode === "tool") return { tool: "shell", input: "untrusted" };
        throw Error("private detail");
      },
      timeoutMs: 40,
      publish: () => assert.fail(),
    });
    if (mode === "revoked") {
      await assert.rejects(run);
      assert.equal(store.read(), null);
    } else {
      await run;
      assert.equal(store.read()[0].state, "failed");
      assert.equal(store.read()[0].error, "generation_failed");
      assert.equal(
        store.db.prepare("SELECT state FROM attempt").get().state,
        mode === "timeout" ? "timeout" : "failed",
      );
    }
  });
test("AC04.2 incompatible request mapping freezes without regenerating", async (t) => {
  const { store } = setup(t);
  store.db.exec("UPDATE event SET submission=999");
  const w = consumer(store);
  await execute(store, w, w.claim(), { publish: () => assert.fail() });
  assert.equal(store.read()[0].state, "review");
  assert.equal(store.db.prepare("SELECT count(*) n FROM attempt").get().n, 0);
  assert.equal(w.claim(), null);
});
