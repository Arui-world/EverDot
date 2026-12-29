import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { truncateSync, readFileSync, writeFileSync } from "node:fs";
import { fixture, request } from "./fixture.mjs";
import "../../specs/p4-browser/lab/mock.mjs";
import { getWireEvents } from "../../specs/p4-browser/lab/wire.mjs";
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
  const w = consumer(store, () => Date.now());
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
  const run = async (checkpoint, barrier, extra) => {
    const job = w.claim();
    assert.ok(job);
    await execute(store, w, job, {
      publish: (text) => enqueue(store, job, text),
      checkpoint,
      barrier,
      ...extra,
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
  const context = { store, db, run, config, connections, id, act, view, call, mutate, writes };
  assert.equal(tick(store), 1);
  if (!register) return context;
  await run();
  await delay(3);
  assert.equal(tick(store), 1);
  if (register === "live") return context;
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

for (const step of ["alias", "slot", "submit"])
  test(`AC03.3 CR01 cancel after reservation before receiving ${step}`, async (t) => {
    const { store, db, run, decide, config, connections, id, writes } = await setup(t);
    const { openBrowserControl } = await import("../../dist/apps/server/src/control.js");
    const peer = openBrowserControl(config);
    connections.add(peer.db);
    assert.equal((await decide()).status, 200);
    const actions = [];
    getWireEvents((kind, name) => {
      if (kind === "action") actions.push(name);
    });
    t.after(() => getWireEvents(() => {}));
    const write = store.write;
    let cancelled;
    t.mock.method(store, "write", (fn) => {
      const value = write(fn);
      if (!cancelled && db.prepare("SELECT 1 FROM browser_action WHERE name=?").get(step)) {
        const { revision } = peer.db.prepare("SELECT revision FROM goal").get();
        cancelled = command(peer, { key: "cancel", action: "cancel", revision }, id).status;
      }
      return value;
    });
    await run();
    assert.equal(cancelled, 202);
    assert.ok(!actions.includes(step));
    assert.equal(db.prepare("SELECT count(*) n FROM browser_claim").get().n, 0);
    assert.equal(writes(), 0);
  });

async function assertNextQuery(store, call, run) {
  const response = await call("/goals", {
    key: "next",
    objective: "next",
    result: "browser_read",
    activityId: "museum",
  });
  assert.equal(response.status, 202);
  assert.equal(tick(store), 1);
  await run();
  assert.equal(dispatch(store), true);
}

for (const point of ["approved", "after_alias", "held"])
  test(`AC01.3 CR02 changed terms at ${point} retire only this goal`, async (t) => {
    const { store, run, decide, mutate, view, writes, call, event } = await setup(t);
    assert.equal((await decide()).status, 200);
    await run((name) => {
      if (name === point) mutate("'$.form',2");
    });
    assert.equal(writes(), 0);
    assert.equal((await view()).reason, "conditions_changed");
    assert.equal(store.approvals.byEvent(event).status, "closed");
    await assertNextQuery(store, call, run);
  });

for (const stage of ["settled", "claim", "visible", "query"])
  test(`AC01.4 CR03 conflicting Pi tool result before ${stage}`, async (t) => {
    const { store, db, run, config, view } = await setup(t, false);
    function damage() {
      const { event } = db.prepare("SELECT event FROM goal_step").get();
      const pi = new DatabaseSync(stepPath(join(config.dir, `${store.session}.sqlite`), event));
      try {
        assert.equal(
          pi
            .prepare(
              "UPDATE entries SET record=json_set(record,'$.model[0].content[0].text','blocked','$.model[0].isError',json('true')) WHERE json_extract(record,'$.model[0].role')='toolResult'",
            )
            .run().changes,
          6,
        );
      } finally {
        pi.close();
      }
    }
    await run(undefined, async (point) => {
      if (stage === "settled" && point === "settled") damage();
    });
    if (stage === "claim") damage();
    const sent = dispatch(store, undefined, stage === "visible" ? damage : undefined);
    assert.equal(sent, stage === "query");
    if (sent) damage();
    assert.equal(store.read().length, 0);
    assert.equal((await view()).answer, null);
    assert.equal(db.prepare("SELECT count(*) n FROM visible").get().n, Number(sent));
  });

for (const pauses of [0, 3])
  test(`AC03.3 CR04 live approval with ${pauses} alias pauses`, async (t) => {
    const { store, run, db, act, view, writes } = await setup(t, "live");
    let remaining = pauses,
      original;
    function checkpoint(name) {
      if (name === "after_alias" && remaining > 0) {
        remaining--;
        act("pause");
        act("resume");
      }
    }
    const event = await run(checkpoint, undefined, {
      keepPreview() {
        const { event } = db.prepare("SELECT event FROM goal_step WHERE ordinal=2").get();
        original = store.approvals.byEvent(event);
        store.write(() =>
          store.approvals.decision(original.id, {
            action: "approve",
            key: "live",
            revision: original.revision,
            digest: original.digest,
          }),
        );
        return true;
      },
    });
    assert.ok(original);
    for (let i = 0; i < pauses; i++) assert.equal(await run(checkpoint), event);
    assert.equal(remaining, 0);
    assert.equal((await view()).budget.dispatch.used, 9 + 5 * pauses);
    assert.equal(store.approvals.byEvent(event).task, original.task);
    assert.equal(writes(), 1);
    assert.ok(dispatch(store));
  });

test("AC02.1 CR05 local provider sees only the approved projection", async (t) => {
  const { store, run, db, mutate } = await setup(t, false);
  const { hash } = await import("../../dist/packages/evidence/src/vault.js");
  mutate("'$.notice',json_object('area','body','text','notice-test')");
  const inputs = [];
  await run(undefined, undefined, { browserInput: (input) => inputs.push(input) });
  assert.equal(inputs.length, 7);
  assert.deepEqual(
    inputs.map(hash),
    db
      .prepare("SELECT digest FROM goal_request ORDER BY id")
      .all()
      .map((r) => r.digest),
  );
  for (const [index, input] of inputs.entries()) {
    assert.deepEqual(JSON.parse(input), [
      "activity-v1",
      1,
      "garden",
      "browser_read",
      index < 4 ? null : ["untrusted", "GARDEN V2", "notice-test"],
      null,
      Array.from({ length: index }, (_, n) => [n + 1, "confirmed"]),
    ]);
  }
  assert.ok(dispatch(store));
});

for (const size of [65536, 65537])
  test(`AC02.2 CR06 download admission ${size} bytes`, async (t) => {
    const { store, run, db, mutate } = await setup(t, false);
    mutate(`'$.summary',printf('%.*c',${size},'a')`);
    const received = [];
    getWireEvents((kind, n) => {
      if (kind === "download_bytes") received.push(n);
    });
    t.after(() => getWireEvents(() => {}));
    await run();
    const allowed = size === 65536;
    assert.deepEqual(received, allowed ? [size] : []);
    assert.equal(
      db.prepare("SELECT count(*) n FROM browser_object WHERE fileIdentity IS NOT NULL").get().n,
      allowed ? 2 : 0,
    );
    assert.equal(dispatch(store), allowed);
  });

for (const point of ["after_slot", "prepared", "held", "claimed"])
  test(`AC03.3 CR01 CR07 approval expires at ${point} with a live lease`, async (t) => {
    const { store, db, run, card, decide, writes, view, call, event } = await setup(t);
    // Acquire the 15 s lease just before expiry so only the approval expires.
    let now = card.expires - 2000;
    t.mock.method(Date, "now", () => now);
    assert.equal((await decide()).status, 200);
    let buttons = 0;
    getWireEvents((kind) => {
      if (
        point === "prepared" &&
        kind === point &&
        db.prepare("SELECT 1 FROM browser_action WHERE name='submit'").get()
      )
        now = card.expires;
      if (kind === "button") buttons++;
    });
    t.after(() => getWireEvents(() => {}));
    await run((name) => {
      if (name === point) now = card.expires;
    });
    assert.equal(now, card.expires);
    const claimed = point === "claimed";
    assert.equal(buttons, Number(claimed || point === "held"));
    assert.equal(db.prepare("SELECT count(*) n FROM browser_claim").get().n, Number(claimed));
    assert.equal(writes(), Number(claimed));
    const current = store.approvals.byId(card.id);
    assert.equal(current.state, claimed ? "consumed" : "expired");
    assert.equal(current.status, claimed ? "confirmed" : "closed");
    assert.equal((await view()).reason, claimed ? null : "expired");
    assert.equal(dispatch(store), claimed);
    tick(store);
    assert.notEqual(db.prepare("SELECT state FROM event WHERE id=?").get(event).state, "review");
    assert.equal(
      db
        .prepare(`SELECT count(*) n FROM browser_dispatch d JOIN browser_attempt t ON t.id=d.attempt
        WHERE t.event=? AND d.state='open'`)
        .get(event).n,
      0,
    );
    await assertNextQuery(store, call, run);
  });

for (const conflict of ["missing", "consumed"])
  test(`AC03.3 CR07 expiry cannot clear a ${conflict} dispatch record`, async (t) => {
    const { store, db, run, card, decide, writes, event } = await setup(t);
    let now = card.expires - 2000;
    t.mock.method(Date, "now", () => now);
    assert.equal((await decide()).status, 200);
    let changed;
    await run((name) => {
      if (name !== "held") return;
      // Simulate lost evidence only in this disposable control database.
      if (conflict === "missing") db.exec("DROP TRIGGER keep_dispatch");
      changed =
        conflict === "missing"
          ? db.prepare("DELETE FROM browser_dispatch WHERE effectKey=?").run(card.effectKey)
          : db
              .prepare("UPDATE browser_dispatch SET consumed=? WHERE effectKey=?")
              .run(now, card.effectKey);
      now = card.expires;
    });
    assert.equal(changed?.changes, 1);
    tick(store);
    assert.equal(db.prepare("SELECT state FROM event WHERE id=?").get(event).state, "review");
    assert.equal(writes(), 0);
    assert.equal(dispatch(store), false);
  });

for (const interrupt of [false, true])
  test(
    `AC03.3 CR04 CR08 worker yields for another goal: ${interrupt}`,
    { timeout: 30000 },
    async (t) => {
      const { store, call, db, writes, view, id } = await setup(t, "live");
      const { startWorker } = await import("../../dist/packages/worker/src/pump.js");
      const { event } = db.prepare("SELECT event FROM goal_step WHERE ordinal=2").get();
      let running;
      const worker = startWorker(store, (s, w, job, options) =>
        execute(s, w, job, {
          ...options,
          async barrier(name) {
            if (job.id === event && name === "settled") running = await view();
          },
        }),
      );
      async function waitFor(read) {
        for (let i = 0; i < 400; i++) {
          const result = read();
          if (result) return result;
          await delay(50);
        }
        throw Error("worker stalled");
      }
      try {
        const card = await waitFor(() => store.approvals.byEvent(event));
        assert.equal((await view()).state, "waiting_approval");
        if (interrupt) {
          const r = await call("/goals", {
            key: "other",
            objective: "other",
            result: "browser_read",
            activityId: "museum",
          });
          assert.equal(r.status, 202);
          worker.wake();
          await waitFor(() => store.read().length === 1);
          assert.equal(writes(), 0);
          assert.equal(store.approvals.byEvent(event).parked, 1);
        }
        assert.equal(
          (
            await call(`/approvals/${card.id}/decisions`, {
              action: "approve",
              key: "worker",
              revision: card.revision,
              digest: card.digest,
            })
          ).status,
          200,
        );
        worker.wake();
        await waitFor(() => store.read().length === (interrupt ? 2 : 1));
        assert.equal(
          db.prepare("SELECT count(*) n FROM browser_attempt WHERE event=?").get(event).n,
          interrupt ? 13 : 9,
        );
        assert.equal(writes(), 1);
        assert.equal(running.steps.at(-1).effect, "confirmed");
        assert.equal(running.state, "running");
        assert.equal(running.label, "进行中");
        assert.deepEqual(
          db
            .prepare("SELECT state FROM goal_history WHERE goal=? ORDER BY seq DESC LIMIT 3")
            .all(id)
            .map((r) => r.state),
          ["completed", "running", "waiting_approval"],
        );
      } finally {
        await worker.stop();
      }
    },
  );

test("AC03.3 CR05 pause after claim resumes the answer without a new submission", async (t) => {
  const { store, run, decide, act, writes, event } = await setup(t);
  assert.equal((await decide()).status, 200);
  let hit = false;
  await run((name) => {
    if (name === "claimed") {
      hit = true;
      act("pause");
      act("resume");
    }
  });
  assert.ok(hit);
  assert.equal(store.approvals.byEvent(event).status, "confirmed");
  assert.equal(await run(), event);
  assert.equal(writes(), 1);
  assert.ok(dispatch(store));
});
