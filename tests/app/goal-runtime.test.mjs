import test from "node:test";
import assert from "node:assert/strict";
import { createApi } from "../../dist/apps/server/src/api.js";
import { request } from "./fixture.mjs";
import { local } from "./private.mjs";
import { parseGoal } from "../../dist/packages/core/src/goal.js";
import { getGoal, command, tick } from "../../dist/packages/worker/src/goals.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { enqueue, dispatch } from "../../dist/packages/worker/src/outbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { readdirSync } from "node:fs";
const base = { key: "one", objective: "keep it", count: 1, result: "private_text", text: "sample" };
function setup(t, spec = base, leaseClock = Date.now) {
  const { store, config, connect } = local(t);
  const id = command(store, parseGoal(JSON.stringify(spec), true)).id;
  tick(store);
  const { db } = store,
    w = consumer(store, leaseClock);
  const other = connect();
  const run = async (checkpoint) => {
    const job = w.claim();
    assert.ok(job, "no claim");
    const out = await execute(store, w, job, {
      checkpoint,
      publish: (text) => enqueue(store, job, text),
    });
    assert.equal(out, true);
    const row = db.prepare("SELECT state,error FROM event WHERE id=?").get(job.id);
    assert.notEqual(row.state, "review", JSON.stringify(row));
    return job;
  };
  const state = () => getGoal(db, id);
  const action = (action, details = {}) =>
    command(other, { action, revision: state().revision, key: action, ...details }, id);
  const card = () =>
    store.approvals.byEvent(
      db.prepare("SELECT event FROM goal_step ORDER BY ordinal DESC LIMIT 1").get().event,
    );
  const decide = (action = "approve") => {
    const c = card();
    assert.ok(c);
    return store.write(() =>
      store.approvals.decision(c.id, {
        key: action,
        revision: c.revision,
        digest: c.digest,
        action,
      }),
    );
  };
  const effects = () => readdirSync(config.dir).filter((f) => f.startsWith("artifact-")).length;
  return { config, store, run, db, id, action, state, decide, card, effects, other };
}
test("AC02.1 P3 multi-run user confirmation, original objective and proof", async (t) => {
  const { store, run, db, state, decide, action, card, effects } = setup(t, {
    ...base,
    intervalMs: 1,
    count: 2,
    confirmBetween: true,
  });
  const first = await run();
  assert.equal(state().state, "waiting_input");
  assert.equal(dispatch(store), false);
  const { digest } = db.prepare("SELECT digest FROM goal_step").get();
  assert.equal(action("confirm", { ordinal: 1, todo: state().todo, digest }).status, 202);
  await new Promise((r) => setTimeout(r, 10));
  tick(store);
  const second = await run();
  assert.notEqual(first.id, second.id);
  assert.equal(state().state, "waiting_approval");
  assert.equal(effects(), 0);
  const original = card();
  assert.equal(decide().state, "approved");
  await run();
  assert.equal(state().state, "completed");
  assert.equal(card().task, original.task);
  assert.equal(effects(), 1);
  assert.equal(state().runs, 2);
  assert.equal(dispatch(store), true);
  assert.equal(dispatch(store), false);
  assert.equal(db.prepare("SELECT count(distinct fileId) n FROM goal_step").get().n, 2);
  assert.equal(
    db.prepare("SELECT answer FROM outbox").get().answer,
    "已生成 2 期跟进记录。已核验私有文本成果。",
  );
});
for (const quick of [false, true])
  for (const at of ["before_vote", "awake", "execute"])
    test(
      `AC03.1 P3 resume original Pi task ${at} quick=${quick}`,
      { timeout: 15000 },
      async (t) => {
        const { run, state, decide, action, card, effects } = setup(t);
        const job = await run();
        const original = card();
        decide();
        let seen = 0;
        await run((point) => {
          if (point === at) {
            seen++;
            action("pause");
            if (quick) action("resume");
          }
        });
        assert.equal(seen, 1);
        if (!quick) assert.equal(state().state, "paused");
        assert.equal(effects(), 0);
        if (!quick) assert.equal(action("resume").status, 202);
        assert.equal((await run()).id, job.id);
        assert.equal(state().state, "completed");
        assert.equal(state().runs, 1);
        assert.equal(effects(), 1);
        for (const key of ["task", "submission", "id", "call", "effectKey"])
          assert.equal(card()[key], original[key]);
      },
    );
for (const point of ["reserved", "armed"])
  for (const control of ["pause", "cancel", "revoke", "deadline"]) {
    test(`AC03.2 model handoff ${point} ${control}`, { timeout: 10000 }, async (t) => {
      const { run, state, action, db, other } = setup(t);
      let seen = 0,
        received = 0;
      const now = Date.now;
      try {
        await run((p) => {
          if (p === "received") received++;
          if (p !== point) return;
          seen++;
          if (control === "deadline")
            Date.now = () => Number(db.prepare("SELECT deadline FROM goal_step").get().deadline);
          else if (control === "revoke")
            other.db.exec("UPDATE binding SET enabled=0;UPDATE binding SET enabled=1;");
          else {
            action(control);
            if (control === "pause") action("resume");
          }
        });
      } finally {
        Date.now = now;
      }
      assert.equal(seen, 1);
      assert.equal(received, 0);
      assert.equal(state().reserved, 0);
      assert.equal(db.prepare("SELECT state FROM goal_request").get().state, "void");
      if (control === "pause") {
        await run();
        assert.equal(state().state, "waiting_approval");
      }
    });
  }
for (const stage of ["before", "during", "after"])
  test(`AC03.3 authority change ${stage} visibility`, async (t) => {
    const { run, state, store, db, other } = setup(t, {
      ...base,
      text: undefined,
      result: "record",
    });
    await run();
    assert.equal(state().state, "completed");
    const revoke = () => other.db.exec("UPDATE binding SET enabled=0;UPDATE binding SET enabled=1");
    if (stage === "before") revoke();
    assert.equal(
      dispatch(store, undefined, stage === "during" ? revoke : undefined),
      stage === "after",
    );
    if (stage === "after") revoke();
    assert.equal(dispatch(store), false);
    assert.equal(db.prepare("SELECT count(*) n FROM visible").get().n, stage === "after" ? 1 : 0);
    assert.equal(
      db.prepare("SELECT state FROM outbox").get().state,
      stage === "after" ? "delivered" : "blocked_authority",
    );
    assert.equal(state().state, "completed");
    assert.deepEqual(store.read(), []);
  });
test("AC03.3 substituted delivery never becomes visible", async (t) => {
  const { run, store, db } = setup(t, { ...base, text: undefined, result: "record" });
  await run();
  db.exec("UPDATE outbox SET answer='external success'");
  assert.equal(dispatch(store), false);
  assert.equal(db.prepare("SELECT state FROM outbox").get().state, "blocked_integrity");
});
for (const control of ["cancel", "revoke", "deadline"])
  for (const at of ["execute", "claimed", "invoke", "effect", "receipt"])
    test(`AC03.2 ${control} vs ${at}`, async (t) => {
      const { run, state, action, store, effects, decide, card, other, db } = setup(t);
      await run();
      decide();
      let seen = 0;
      await run((p) => {
        if (p === at) {
          seen++;
          if (control === "cancel") action("cancel");
          else if (control === "revoke")
            other.db.exec("UPDATE binding SET enabled=0; UPDATE binding SET enabled=1");
          else tick(other, Number(db.prepare("SELECT deadline FROM goal_step").get().deadline));
        }
      });
      assert.equal(seen, 1);
      assert.equal(state().state, control === "cancel" ? "cancelled" : "stopped");
      store.approvals.reconcile(true);
      assert.equal(effects(), ["effect", "receipt"].includes(at) ? 1 : 0);
      if (["claimed", "invoke"].includes(at)) assert.equal(card().status, "unknown");
      assert.equal(dispatch(store), false);
      assert.equal(consumer(store).claim(), null);
    });
test(
  "AC03.1 pause before the first proposal preserves the generation",
  { timeout: 10000 },
  async (t) => {
    const { run, action, state, card, decide, effects } = setup(t);
    await run((p) => {
      if (p === "before_proposal") action("pause");
    });
    assert.equal(state().state, "paused");
    assert.equal(card(), undefined);
    action("resume");
    await run();
    assert.equal(state().state, "waiting_approval");
    decide();
    await run();
    assert.equal(effects(), 1);
    assert.equal(state().proposals, 1);
  },
);
for (const end of ["revoke", "deny", "expire"])
  test(`AC03.1 paused decision ${end}`, async (t) => {
    const { store, run, action, state, card, decide, effects, db } = setup(t);
    await run();
    if (end !== "deny") decide();
    action("pause");
    if (end === "deny") assert.equal(decide(), false);
    if (end === "expire") tick(store, card().expires);
    else assert.equal(decide(end).state, end === "deny" ? "denied" : "revoked");
    assert.equal(state().state, "stopped");
    assert.equal(consumer(store).claim(), null);
    assert.equal(db.prepare("SELECT state FROM event").get().state, "failed");
    assert.equal(effects(), 0);
  });
test("AC01.2 late confirmation overflow closes todo once and retains proof", async (t) => {
  const { store, run, state, id, db, other } = setup(t, {
    ...base,
    count: 2,
    intervalMs: 2,
    confirmBetween: true,
  });
  await run();
  const { digest } = db.prepare("SELECT digest FROM goal_step").get();
  const cmd = {
    key: "confirm",
    action: "confirm",
    revision: state().revision,
    ordinal: 1,
    digest,
    todo: state().todo,
  };
  const now = Number.MAX_SAFE_INTEGER - 1;
  assert.equal(command(store, { ...cmd, todo: "wrong" }, id, now).status, 409);
  const accepted = command(store, cmd, id, now);
  assert.equal(accepted.status, 202);
  assert.equal(command(other, cmd, id, now).receipt, accepted.receipt);
  assert.equal(state().reason, "time_overflow");
  assert.equal(state().todo, null);
  assert.equal(state().due, null);
  assert.equal(tick(other, now), 0);
  assert.equal(state().runs, 1);
  assert.equal(
    db.prepare("SELECT confirmed FROM goal_step WHERE digest=?").get(digest).confirmed,
    cmd.todo,
  );
});
test("AC01.2 late automatic settlement overflow keeps its own record", async (t) => {
  const real = Date.now(),
    gap = Number.MAX_SAFE_INTEGER - real - 2000000;
  const { store, run, state, db } = setup(
    t,
    {
      ...base,
      firstDueAt: real + 10000,
      count: 2,
      intervalMs: gap,
    },
    () => Date.now(),
  );
  const late = real + 2500000;
  t.mock.method(Date, "now", () => late);
  assert.equal(tick(store), 1);
  await run();
  assert.equal(state().reason, "time_overflow");
  assert.equal(state().due, null);
  assert.equal(db.prepare("SELECT count(*) n FROM goal_step WHERE digest IS NOT NULL").get().n, 1);
  assert.equal(tick(store), 0);
});
test("AC04.1 re-enabling cannot grant access to old cards, proof, audit or private results", async (t) => {
  const { store, run, state, db, config, card, decide } = setup(t);
  await run();
  decide();
  const j = await run();
  assert.equal(dispatch(store), true);
  const { app, control } = createApi(config, () => {});
  try {
    const paths = [
      `/messages/${j.id}`,
      `/messages/${j.id}/approvals`,
      `/approvals/${card().id}`,
      `/evidence/${card().target}`,
      `/audit/runs/${j.run}`,
    ];
    const get = (path) => request(app, config, null, path);
    for (const path of paths) assert.equal((await get(path)).status, 200);
    db.exec("UPDATE binding SET enabled=0;UPDATE binding SET enabled=1");
    for (const path of paths) assert.equal((await get(path)).status, 404);
    const view = await (await get(`/goals/${state().id}`)).json();
    assert.equal(view.restricted, true);
    assert.equal(view.state, "completed");
    assert(!("objective" in view));
  } finally {
    control.db.close();
  }
});
for (const field of [3, 7])
  test(`AC03.3 missing objective or forged prior reference blocks generation ${field}`, async (t) => {
    const { store, run, db, state } = setup(t, { ...base, count: 2, intervalMs: 1 });
    await run();
    await new Promise((r) => setTimeout(r, 10));
    tick(store);
    db.prepare("UPDATE event SET input=json_set(input,?,'forged') WHERE state='pending'").run(
      `$[${field}]`,
    );
    const w = consumer(store),
      j = w.claim();
    let received = 0;
    await execute(store, w, j, {
      checkpoint: (p) => {
        if (p === "received") received++;
      },
      publish: () => assert.fail(),
    });
    assert.equal(received, 0);
    assert.equal(state().proposals, 0);
    assert.equal(db.prepare("SELECT state FROM event WHERE id=?").get(j.id).state, "review");
  });
test("AC03.3 a replaced historical answer also hides the delivered message", async (t) => {
  const { store, run, db, decide } = setup(t);
  await run();
  decide();
  await run();
  assert(dispatch(store));
  assert.equal(store.read().length, 1);
  assert.throws(() => db.exec("UPDATE goal_step SET record='external success'"));
  db.exec("DROP TRIGGER goal_record; UPDATE goal_step SET record='external success'");
  assert.deepEqual(store.read(), []);
});
for (const at of ["received", "effect", "receipt", "claimed"])
  test(`AC03.2 pause after ${at} consumes no second permission`, { timeout: 10000 }, async (t) => {
    const { store, state, run, action, decide, effects, card, db } = setup(t);
    if (at !== "received") {
      await run();
      decide();
    }
    let hits = 0;
    await run((point) => {
      if (point === at) {
        hits++;
        action("pause");
      }
    });
    assert.equal(hits, 1);
    assert.equal(state().state, "paused");
    store.approvals.reconcile(true);
    action("resume");
    if (at === "claimed") {
      assert.equal(card().status, "unknown");
      assert.equal(effects(), 0);
      assert.equal(consumer(store).claim(), null);
      return;
    }
    await run();
    if (at === "received") {
      assert.equal(state().state, "waiting_approval");
      decide();
      await run();
    }
    assert.equal(state().state, "completed");
    assert.equal(effects(), 1);
    assert.equal(
      db.prepare("SELECT count(*) n FROM goal_request WHERE state='settled'").get().n,
      2,
    );
  });
