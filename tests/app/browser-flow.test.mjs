import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { truncateSync, readFileSync, writeFileSync } from "node:fs";
import { fixture, request } from "./fixture.mjs";
import "../../specs/p4-browser/lab/mock.mjs";
const { keys } = await import("./private.mjs");
const { createApi } = await import("../../dist/apps/server/src/api.js");
const { tick, command } = await import("../../dist/packages/worker/src/goals.js");
const { consumer } = await import("../../dist/packages/worker/src/inbox.js");
const { execute } = await import("../../dist/packages/runtime/src/session.js");
const { enqueue, dispatch } = await import("../../dist/packages/worker/src/outbox.js");
const { station } = await import("../../dist/packages/browser/src/station.js");
const { stepPath } = await import("../../dist/packages/runtime/src/goal-store.js");
async function setup(t, register = true, dot = "dot") {
  const { config, connections } = fixture(t);
  config.keys = keys();
  config.dot = dot;
  const { control: store, app } = createApi(config, () => {}, "init");
  const { db, approvals: book } = store;
  connections.add(db);
  const w = consumer(store);
  const call = (path, body, auth = config) => request(app, auth, body, path);
  const result = await call("/goals", {
    key: "one",
    activityId: "garden",
    objective: "sample",
    ...(register
      ? { result: "browser_register", alias: "guest", slot: "am", intervalMs: 1 }
      : { result: "browser_read" }),
  });
  assert.equal(result.status, 202);
  const { id } = await result.json();
  const view = async () => (await call(`/goals/${id}`)).json();
  const run = async (checkpoint, barrier) => {
    const job = w.claim();
    assert.ok(job);
    await execute(store, w, job, {
      publish: (text) => enqueue(store, job, text),
      checkpoint,
      barrier,
    });
    return job.id;
  };
  const act = (action) =>
    assert.equal(
      command(
        store,
        {
          key: randomUUID(),
          action,
          revision: db.prepare("SELECT revision FROM goal").get().revision,
        },
        id,
      ).status,
      202,
    );
  const mutate = (expr) => {
    const peer = new DatabaseSync(store.browser.site);
    try {
      peer.exec(
        `UPDATE activity SET version=version+1,definition=json_set(definition,'$.version',version+1,${expr}) WHERE id='garden'`,
      );
    } finally {
      peer.close();
    }
  };
  const writes = () => {
    const peer = new DatabaseSync(store.browser.site, { readOnly: true });
    try {
      return peer.prepare("SELECT count(*) n FROM registration").get().n;
    } finally {
      peer.close();
    }
  };
  const context = { store, db, run, config, id, act, view, call, mutate, writes };
  assert.equal(tick(store), 1);
  if (!register) return context;
  await run();
  await delay(3);
  assert.equal(tick(store), 1);
  const event = await run();
  const card = book.byEvent(event);
  assert.equal(card?.state, "pending");
  const decide = async (action = "approve", key = "ok") => {
    const i = book.byEvent(event);
    return call(`/approvals/${i.id}/decisions`, {
      action,
      key,
      revision: i.revision,
      digest: i.digest,
    });
  };
  return { ...context, card, event, decide };
}
for (const point of ["approved", "after_alias", "held"])
  test(`AC03.3 continue original browser tool after rapid pause at ${point}`, async (t) => {
    const { store, db, run, event, card, decide, act, writes } = await setup(t);
    assert.equal((await decide()).status, 200);
    let hit = false;
    await run((name) => {
      if (name === point) {
        hit = true;
        act("pause");
        act("resume");
      }
    });
    assert.ok(hit);
    assert.equal(writes(), 0);
    assert.equal(store.approvals.byEvent(event).status, "ready");
    assert.equal(await run(), event);
    assert.equal(store.approvals.byEvent(event).task, card.task);
    assert.equal(store.approvals.byEvent(event).status, "confirmed");
    assert.equal(db.prepare("SELECT count(*) n FROM browser_claim").get().n, 1);
    assert.equal(writes(), 1);
    assert.equal(dispatch(store), true);
  });
for (const change of ["'$.form',2", "'$.slots.am','noon'", "'$.subjects.guest','guest-new'"])
  test(`AC01.3 permanent refusal for ${change}`, async (t) => {
    const { store, db, run, event, decide, mutate, writes } = await setup(t);
    assert.equal((await decide()).status, 200);
    await run((point) => {
      if (point === "claimed") mutate(change);
    });
    assert.equal(store.approvals.byEvent(event).status, "not_applied");
    assert.equal(writes(), 0);
    assert.equal(dispatch(store), false);
    const permit = JSON.parse(db.prepare("SELECT permit FROM browser_claim").get().permit);
    const peer = station(store.browser.site);
    const http = await peer.listen();
    try {
      const refusal = peer.lookup(permit);
      assert.equal(refusal.reason, "changed");
      mutate("'$.form',1,'$.slots.am','09:00–10:00 UTC+08','$.subjects.guest','guest-a'");
      await http.exchange("/join/garden", permit);
      assert.deepEqual(peer.lookup(permit), refusal);
      assert.equal(writes(), 0);
    } finally {
      http.close();
      peer.close();
    }
  });
test("AC01.4 original evidence in both periods is owner-only and a broken original hides earlier delivery", async (t) => {
  const { store, db, run, config, id, view, call, decide } = await setup(t);
  assert.equal((await decide()).status, 200);
  await run();
  assert.ok(dispatch(store));
  const goal = await view();
  assert.equal(goal.objects.length, 4);
  assert.equal(goal.answer, store.read()[0].answer);
  const paths = [];
  for (const object of goal.objects) {
    const path = `/goals/${id}/objects/${object.key}`;
    const response = await call(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await response.json()).digest, object.digest);
    assert.equal((await call(path, undefined, { token: "x" })).status, 401);
    paths.push(join(config.dir, `browser-${object.key}.enc`));
  }
  const original = readFileSync(paths[0]);
  writeFileSync(paths[0], readFileSync(paths[2]));
  assert.equal((await view()).integrity, false);
  assert.equal(store.read().length, 0);
  writeFileSync(paths[0], original);
  assert.equal((await view()).answer, goal.answer);
  db.exec("UPDATE outbox SET answer='invalid'");
  assert.equal((await view()).answer, null);
  assert.equal(store.read().length, 0);
  assert.equal(db.prepare("SELECT status FROM effect").get().status, "confirmed");
  assert.equal(db.prepare("SELECT count(*) n FROM visible").get().n, 1);
});
for (const boundary of ["settled", "claim", "visible", "query"])
  test(`AC01.4 invalid original at ${boundary}`, async (t) => {
    const { store, run, db, config, view } = await setup(t, false);
    function damage() {
      const { id } = db.prepare("SELECT id FROM browser_object WHERE type='capture'").get();
      truncateSync(join(config.dir, `browser-${id}.enc`), 10);
    }
    await run(undefined, async (point) => {
      if (point === "settled" && boundary === "settled") damage();
    });
    if (boundary === "claim") damage();
    const sent = dispatch(store, undefined, boundary === "visible" ? damage : undefined);
    assert.equal(sent, boundary === "query");
    if (sent) damage();
    assert.equal(store.read().length, 0);
    assert.equal((await view()).answer, null);
    assert.equal(db.prepare("SELECT count(*) n FROM visible").get().n, Number(sent));
  });
test("AC01.4 original Pi tool substitution cannot complete delivery", async (t) => {
  const { store, run, db, config } = await setup(t, false);
  const event = await run();
  const pi = new DatabaseSync(stepPath(join(config.dir, `${store.session}.sqlite`), event));
  try {
    pi.exec(
      "UPDATE tasks SET record=json_set(record,'$.input.callId','other') WHERE kind='pi.tool'",
    );
  } finally {
    pi.close();
  }
  assert.equal(dispatch(store), false);
  assert.equal(db.prepare("SELECT state FROM outbox").get().state, "blocked_integrity");
});
for (const final of [24, 25])
  test(`AC03.3 exact browser dispatch boundary ${final}`, async (t) => {
    const { store, db, run, decide, act, writes, event } = await setup(t);
    assert.equal((await decide()).status, 200);
    for (const point of [final === 24 ? "after_alias" : "after_slot", "after_slot"]) {
      let hit = false;
      await run((name) => {
        if (name === point) {
          hit = true;
          act("pause");
          act("resume");
        }
      });
      assert.ok(hit);
    }
    await run();
    assert.equal(
      db.prepare("SELECT count(*) n FROM browser_attempt WHERE event=?").get(event).n,
      24,
    );
    assert.equal(writes(), Number(final === 24));
    assert.equal(dispatch(store), final === 24);
  });
for (const point of ["approved", "after_alias", "held"])
  test(`AC03.3 withdrawal before C3 at ${point}`, async (t) => {
    const { store, db, run, decide, card, writes, view } = await setup(t);
    assert.equal((await decide()).status, 200);
    let hit = false;
    await run((name) => {
      if (name === point) {
        hit = true;
        assert.ok(
          store.write(() =>
            store.approvals.decision(card.id, {
              action: "revoke",
              key: "revoke",
              digest: card.digest,
              revision: card.revision + 1,
            }),
          ),
        );
      }
    });
    assert.ok(hit);
    assert.equal(writes(), 0);
    assert.equal(db.prepare("SELECT count(*) n FROM browser_claim").get().n, 0);
    assert.equal((await view()).reason, "revoked");
  });
for (const kind of ["deny", "cancel", "expire", "conditions", "repeat"])
  test(`AC01.2 post-preview ${kind}`, async (t) => {
    const { store, db, act, decide, card, mutate, run, writes, view } = await setup(t);
    if (kind === "deny") assert.equal((await decide("deny")).status, 200);
    else if (kind === "cancel") act("cancel");
    else if (kind === "expire") {
      t.mock.method(Date, "now", () => card.expires - 1);
      assert.equal((await decide()).status, 200);
      Date.now.mock.mockImplementation(() => card.expires);
      tick(store);
      assert.equal(store.approvals.byId(card.id).status, "closed");
    } else if (kind === "conditions") {
      assert.equal((await decide()).status, 200);
      mutate("'$.form',2");
      await run();
    } else {
      assert.equal((await decide()).status, 200);
      const repeat = store.write(() =>
        store.approvals.decision(card.id, {
          action: "approve",
          key: "ok",
          digest: card.digest,
          revision: card.revision,
        }),
      );
      assert.equal(repeat.duplicate, true);
      act("cancel");
    }
    assert.ok(["stopped", "cancelled"].includes((await view()).state));
    assert.equal(db.prepare("SELECT count(*) n FROM browser_attempt").get().n, 12);
    assert.equal(writes(), 0);
  });
test("AC03.2 two single-Dot installations cannot read or substitute one another's evidence", async (t) => {
  const a = await setup(t, false, "left"),
    b = await setup(t, false, "right");
  for (const c of [a, b]) {
    await c.run();
    assert.ok(dispatch(c.store));
  }
  const x = (await a.view()).objects[0],
    y = (await b.view()).objects[0];
  assert.notEqual(x.key, y.key);
  assert.equal(x.digest, y.digest);
  assert.equal((await b.call(`/goals/${b.id}/objects/${x.key}`)).status, 404);
  assert.equal((await a.call(`/goals/${a.id}/objects/${x.key}`, undefined, b.config)).status, 401);
  writeFileSync(
    join(a.config.dir, `browser-${x.key}.enc`),
    readFileSync(join(b.config.dir, `browser-${y.key}.enc`)),
  );
  assert.equal((await a.view()).answer, null);
  assert.ok((await b.view()).answer);
});
test("AC01.4 locally consistent but fabricated delivery is hidden", async (t) => {
  const { hash } = await import("../../dist/packages/evidence/src/vault.js");
  const { store, db, run, view } = await setup(t, false);
  await run();
  const body = "invented",
    manifest = "[]";
  db.prepare("UPDATE goal_delivery SET manifest=?,digest=?").run(
    manifest,
    hash(JSON.stringify([body, manifest])),
  );
  db.prepare("UPDATE outbox SET answer=?").run(body);
  assert.equal(dispatch(store), false);
  assert.equal((await view()).integrity, false);
  assert.equal(store.read().length, 0);
});
test("AC03.1 lost browser confirmation uses only the terminal lookup", async (t) => {
  const { getWireEvents } = await import("../../specs/p4-browser/lab/wire.mjs");
  const { store, run, writes, decide, event } = await setup(t);
  assert.equal((await decide()).status, 200);
  let lost = 0;
  getWireEvents((point) => {
    if (point === "station_commit") {
      lost++;
      throw Error("lost confirmation");
    }
  });
  try {
    await run();
  } finally {
    getWireEvents(() => {});
  }
  assert.equal(lost, 1);
  assert.equal(writes(), 1);
  assert.equal(store.approvals.byEvent(event).status, "confirmed");
  assert.ok(dispatch(store));
});
for (const stage of ["settled", "claim", "visible", "query"])
  test(`AC01.4 receipt association checked before ${stage}`, async (t) => {
    const { store, run, writes, decide, db, view } = await setup(t);
    assert.equal((await decide()).status, 200);
    function conflict() {
      db.exec("UPDATE effect SET result=(SELECT secret FROM intent)");
    }
    await run(undefined, async (point) => {
      if (stage === "settled" && point === "settled") conflict();
    });
    if (stage === "claim") conflict();
    const sent = dispatch(store, undefined, stage === "visible" ? conflict : undefined);
    assert.equal(sent, stage === "query");
    if (sent) conflict();
    assert.equal(writes(), 1);
    assert.equal(db.prepare("SELECT status FROM effect").get().status, "confirmed");
    assert.equal((await view()).answer, null);
    assert.equal(store.read().length, 0);
  });
