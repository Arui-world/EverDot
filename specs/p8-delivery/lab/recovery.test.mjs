import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { local } from "../../../tests/app/private.mjs";
import { fixture } from "../../../tests/app/fixture.mjs";
import { openControl } from "../../../dist/apps/server/src/control.js";
import { parseGoal } from "../../../dist/packages/core/src/goal.js";
import { command, getGoal, tick } from "../../../dist/packages/worker/src/goals.js";
import { consumer } from "../../../dist/packages/worker/src/inbox.js";
import { dispatch, enqueue } from "../../../dist/packages/worker/src/outbox.js";
import { execute } from "../../../dist/packages/runtime/src/session.js";
import { openGoalStorage, stepPath } from "../../../dist/packages/runtime/src/goal-store.js";

async function run(store) {
  const worker = consumer(store);
  const job = worker.claim();
  assert.ok(job);
  assert.equal(
    await execute(store, worker, job, { publish: (text) => enqueue(store, job, text) }),
    true,
  );
  return job.id;
}

// A rejection is evidence of the migration blocker, never a successful restoration.
test("V01 SR01 copied session is rejected, only the original resumes", async (t) => {
  const dest = fixture(t).config.dir;
  const { store, config, connect } = local(t);
  const spec = {
    key: "backup",
    objective: "synthetic",
    result: "private_text",
    count: 1,
    text: "sample",
  };
  const id = command(store, parseGoal(JSON.stringify(spec), true)).id;
  tick(store);
  const event = await run(store);
  const card = store.approvals.byEvent(event);
  assert.equal(getGoal(store.db, id).state, "waiting_approval");
  const artifacts = (dir) => readdirSync(dir).filter((f) => f.startsWith("artifact-")).length;
  assert.equal(artifacts(config.dir), 0);
  store.db.close();
  cpSync(config.dir, dest, { recursive: true });
  const copy = openControl({ ...config, dir: dest });
  try {
    assert.equal(copy.db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    const step = copy.db.prepare("SELECT * FROM goal_step WHERE goal=? AND event=?").get(id, event);
    assert.equal(step.phase, "mapped");
    assert.equal(copy.approvals.byEvent(event).effectKey, card.effectKey);
    const path = stepPath(join(dest, `${copy.session}.sqlite`), event);
    await assert.rejects(
      openGoalStorage(path, step, () => assert.fail()),
      /replaced session/,
    );
    assert.equal(artifacts(dest), 0);
    assert.equal(copy.db.prepare("SELECT count(*) n FROM visible").get().n, 0);
  } finally {
    copy.db.close();
  }
  const original = connect();
  const approve = (s) =>
    s.write(() =>
      s.approvals.decision(card.id, {
        action: "approve",
        key: "original",
        revision: card.revision,
        digest: card.digest,
      }),
    );
  assert.equal(approve(original).state, "approved");
  assert.equal(await run(original), event);
  assert.equal(dispatch(original), true);
  original.db.close();
  const check = connect();
  assert.equal(approve(check).duplicate, true);
  assert.equal(dispatch(check), false);
  assert.equal(getGoal(check.db, id).state, "completed");
  assert.equal(check.approvals.byEvent(event).effectKey, card.effectKey);
  assert.equal(artifacts(config.dir), 1);
  assert.equal(check.db.prepare("SELECT count(*) n FROM visible WHERE event=?").get(event).n, 1);
});
import { proposal } from "../../../tests/app/private.mjs";
import { restoreSchema6 } from "../../../tests/app/fixture.mjs";
import { DatabaseSync } from "node:sqlite";

test("V01 interrupted migration rolls back unknown effect, stale copy lacks revocation", (t) => {
  const { config, db, book, card, writer, invoke, decide, source, connect } = proposal(t);
  const dest = fixture(t).config.dir;
  decide();
  assert.throws(
    () =>
      invoke(source, (point) => {
        if (point === "claimed") throw Error("interrupted");
      }),
    /interrupted/,
  );
  writer.release();
  book.reconcile(true);
  assert.equal(book.byId(card.id).status, "unknown");
  restoreSchema6(db);
  db.exec("CREATE TABLE goal_step(dummy INTEGER)");
  assert.throws(connect, /goal_step/);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 6);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='goal'").get(), undefined);
  assert.equal(book.byId(card.id).status, "unknown");
  db.exec("DROP TABLE goal_step");
  db.close();
  const migrated = connect();
  assert.equal(migrated.approvals.byId(card.id).status, "unknown");
  migrated.db.close();
  cpSync(config.dir, dest, { recursive: true });
  const original = connect();
  original.db.exec("UPDATE binding SET enabled=0");
  const old = new DatabaseSync(join(dest, "control.db"), { readOnly: true });
  try {
    assert.ok(
      old.prepare("SELECT authority FROM installation").get().authority <
        original.db.prepare("SELECT authority FROM installation").get().authority,
    );
    assert.equal(old.prepare("SELECT enabled FROM binding").get().enabled, 1);
    assert.equal(original.authorized(), false);
    assert.equal(consumer(original).claim(), null);
    assert.equal(readdirSync(dest).filter((x) => x.startsWith("artifact-")).length, 0);
  } finally {
    old.close();
  }
});
