import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fixture } from "../../../tests/app/fixture.mjs";
import { keys } from "../../../tests/app/private.mjs";
import { openBrowserControl } from "../../../dist/apps/server/src/control.js";
import { command, tick } from "../../../dist/packages/worker/src/goals.js";
import { parseBrowserGoal } from "../../../dist/packages/core/src/browser.js";
import { consumer } from "../../../dist/packages/worker/src/inbox.js";
import { execute } from "../../../dist/packages/runtime/src/session.js";
import { enqueue, dispatch } from "../../../dist/packages/worker/src/outbox.js";

for (const register of [false, true])
  test("AC01.1–4 Pi browser " + (register ? "registration" : "query"), async (t) => {
    const { config, connections } = fixture(t);
    config.keys = keys();
    const open = (init = false) => {
      const store = openBrowserControl(config, init);
      connections.add(store.db);
      return store;
    };
    let store = open(true);
    const spec = parseBrowserGoal(
      JSON.stringify({
        key: "one",
        activityId: "museum",
        objective: "合成活动",
        ...(register
          ? { result: "browser_register", alias: "visitor", slot: "pm", intervalMs: 1000 }
          : { result: "browser_read" }),
      }),
    );
    const { id } = command(store, spec);
    async function run(state) {
      const w = consumer(store),
        job = w.claim();
      assert.ok(job);
      const timer = setInterval(() => w.renew(job), 3000);
      try {
        await execute(store, w, job, { publish: (text) => enqueue(store, job, text) });
      } finally {
        clearInterval(timer);
      }
      const db = store.db;
      const result = db.prepare("SELECT state FROM event WHERE id=?").get(job.id);
      assert.equal(result.state, state);
      return job.id;
    }
    assert.equal(tick(store), 1);
    await run("done");
    if (register) {
      assert.equal(dispatch(store), false);
      store.db.close();
      await delay(1050);
      store = open();
      assert.equal(tick(store), 1);
      const event = await run("pending");
      store.db.close();
      store = open();
      const i = store.approvals.byEvent(event);
      assert.equal(i.state, "pending");
      assert.ok(
        store.write(() =>
          store.approvals.decision(i.id, {
            key: "ok",
            action: "approve",
            digest: i.digest,
            revision: i.revision,
          }),
        ),
      );
      await run("done");
      assert.equal(store.approvals.byEvent(event).status, "confirmed");
    }
    assert.equal(dispatch(store), true);
    assert.equal(store.read().length, 1);
    assert.equal(store.db.prepare("SELECT state FROM goal WHERE id=?").get(id).state, "completed");
  });
