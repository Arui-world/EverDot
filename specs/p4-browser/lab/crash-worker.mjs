import "./mock.mjs";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { openBrowserControl } from "../../../dist/apps/server/src/control.js";
import { command, tick } from "../../../dist/packages/worker/src/goals.js";
import { parseBrowserGoal } from "../../../dist/packages/core/src/browser.js";
import { consumer } from "../../../dist/packages/worker/src/inbox.js";
const { execute } = await import("../../../dist/packages/runtime/src/session.js");
import { enqueue, dispatch } from "../../../dist/packages/worker/src/outbox.js";
import { getWireEvents } from "./wire.mjs";

process.once("message", async ({ config, point, refuse }) => {
  const store = openBrowserControl(config, !!point);
  const { db, approvals } = store;
  const log = (s) => appendFileSync(join(config.dir, "counts"), s + "\n", { flush: true });
  channel("http.client.request.start").subscribe(({ request }) => {
    if (request.method === "POST") log("released");
  });
  channel("http.server.request.start").subscribe(({ request }) => {
    if (request.method === "POST") log("accepted");
  });
  function barrier(name) {
    if (name !== point) return;
    process.send({ name });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000);
    throw Error("missed kill");
  }
  getWireEvents((name) => {
    if (name === "button") log(name);
    else barrier(name);
  });
  function checkpoint(name) {
    if (name === "claimed" && refuse) {
      const station = new DatabaseSync(store.browser.site);
      try {
        station.exec(
          "UPDATE activity SET version=2,definition=json_set(definition,'$.version',2,'$.form',2) WHERE id='garden'",
        );
      } finally {
        station.close();
      }
    }
    barrier(name);
  }
  const w = consumer(store);
  async function run() {
    const job = w.claim();
    if (!job) return false;
    const timer = setInterval(() => w.renew(job), 3000);
    try {
      await execute(store, w, job, { publish: (text) => enqueue(store, job, text), checkpoint });
    } finally {
      clearInterval(timer);
    }
    return job.id;
  }
  try {
    if (point) {
      const registration = !point.startsWith("synced") && !point.includes("visible");
      const spec = parseBrowserGoal(
        JSON.stringify({
          key: "one",
          activityId: "garden",
          objective: "laboratory",
          ...(registration
            ? { result: "browser_register", alias: "guest", slot: "am", intervalMs: 1 }
            : { result: "browser_read" }),
        }),
      );
      assert.equal(command(store, spec).status, 202);
      assert.equal(tick(store), 1);
      await run();
      if (registration) {
        await delay(5);
        assert.equal(tick(store), 1);
        const event = await run();
        const i = approvals.byEvent(event);
        assert.ok(
          store.write(() =>
            approvals.decision(i.id, {
              key: "ok",
              action: "approve",
              digest: i.digest,
              revision: i.revision,
            }),
          ),
        );
        await run();
      }
      dispatch(store, () => barrier("before_visible"));
      barrier("after_visible");
      throw Error("unreached " + point);
    }
    approvals.reconcile(true);
    const job = await run();
    dispatch(store);
    process.send({ job });
  } finally {
    db.close();
    process.disconnect();
  }
});
