import { writeFileSync, existsSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { createApi } from "../../dist/apps/server/src/api.js";
import { openControl } from "../../dist/apps/server/src/control.js";
import { reconcileExisting } from "../../dist/apps/server/src/reconcile.js";
import { diagnostic, reserveLog } from "../../dist/packages/worker/src/log.js";
import { request } from "./fixture.mjs";
import { proposal, keys } from "./private.mjs";

test("AC01.3 P2 C2 and C3 hold a write transaction, competing decisions cannot win", (t) => {
  const { db, writer, store, book, job, card, source, connect, artifact } = proposal(t);
  const other = connect();
  other.db.exec("PRAGMA busy_timeout=0");
  const vote = { key: "vote", action: "approve", revision: 1, digest: card.digest };
  const lose = (d) =>
    assert.throws(() => other.write(() => other.approvals.decision(card.id, d)), /locked/);
  store.write(() => {
    assert.equal(book.decision(card.id, vote).state, "approved");
    lose({ ...vote, key: "deny", action: "deny" });
  });
  let interleaved = false;
  const check = () => {
    writer.check();
    if (!db.isTransaction || interleaved) return;
    interleaved = true;
    lose({ ...vote, key: "withdraw", action: "revoke", revision: 2 });
    assert.throws(() => other.approvals.invoke(job, source, writer.check), /locked/);
  };
  assert.equal(book.invoke(job, source, check), "confirmed");
  assert.ok(interleaved && existsSync(artifact));
  assert.equal(
    other.write(() =>
      other.approvals.decision(card.id, {
        ...vote,
        key: "withdraw",
        action: "revoke",
        revision: 2,
      }),
    ),
    false,
  );
  assert.equal(db.prepare("SELECT count(*) n FROM audit WHERE kind='claimed'").get().n, 1);
});
test("AC01.2 P2 missing permission record or failed audit cannot dispatch", (t) => {
  const { db, invoke, decide, artifact } = proposal(t);
  decide();
  db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON audit WHEN NEW.kind='claimed' BEGIN SELECT RAISE(IGNORE); END",
  );
  assert.throws(() => invoke(), /audit failure/);
  assert.equal(db.prepare("SELECT status FROM effect").get().status, "ready");
  db.exec("DROP TRIGGER fail; DELETE FROM decision");
  assert.equal(invoke(), "blocked");
  assert.ok(!existsSync(artifact));
});
test("AC02.2 P2 C4 abort, lost query and repeated recovery preserve evidence even after log quota", (t) => {
  const { db, invoke, book, decide, store, source, writer, card, artifact, config } = proposal(t);
  assert.ok(reserveLog(store, source.event, 10000000));
  diagnostic(store, source.event, "session_report");
  assert.equal(db.prepare("SELECT dropped FROM diagnostic").get().dropped, 1);
  decide();
  db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON audit WHEN NEW.kind='private_object:confirmed' BEGIN SELECT RAISE(ABORT,'no audit'); END",
  );
  assert.throws(() => invoke(), /no audit/);
  const saved = readFileSync(artifact);
  assert.equal(book.byId(card.id).status, "inflight");
  assert.throws(() => reconcileExisting(config.dir, config.keys), /old host/);
  writer.release();
  assert.throws(() => book.reconcile(), /no audit/);
  assert.equal(book.byId(card.id).status, "unknown");
  db.exec("DROP TRIGGER fail");
  book.reconcile();
  book.reconcile(true);
  assert.equal(book.verify(book.byId(card.id)).text, source.text);
  assert.deepEqual(readFileSync(artifact), saved);
  assert.equal(
    db.prepare("SELECT count(*) n FROM audit WHERE kind='private_object:confirmed'").get().n,
    1,
  );
});
test("AC03.2 P2 rotation retains old decryption and detects evidence damage", async (t) => {
  const { config, connections, card, artifact, decide, invoke } = proposal(t);
  decide();
  invoke();
  assert.throws(() => openControl({ ...config, keys: keys() }), /key/);
  const ring = structuredClone(config.keys);
  ring.versions.v2 = keys().versions.v1;
  ring.active = "v2";
  const { app, control } = createApi({ ...config, keys: ring }, () => {});
  connections.add(control.db);
  const path = `/evidence/${card.target}`;
  assert.equal((await request(app, config, null, path)).status, 200);
  writeFileSync(artifact, "corrupt");
  const failed = await request(app, config, null, path);
  assert.equal(failed.status, 503);
  const trail = await (await request(app, config, null, `/audit/runs/${card.origin}`)).json();
  assert.equal(trail.approval.integrityError, true);
  assert.equal(trail.approval.effect, "confirmed");
  assert.equal(trail.approval.detail, undefined);
  assert.ok(trail.history.some((row) => row.kind === "integrity_error"));
});
test("AC03.3 P2 log counter failure prevents emission without suppressing audit", (t) => {
  const { store, source, db, decide, invoke } = proposal(t);
  db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON diagnostic BEGIN SELECT RAISE(ABORT,'no logs'); END",
  );
  let emitted = 0;
  t.mock.method(process.stderr, "write", () => {
    emitted++;
    return true;
  });
  diagnostic(store, source.event, "session_report");
  assert.equal(emitted, 0);
  decide();
  assert.equal(invoke(), "confirmed");
  assert.equal(db.prepare("SELECT count(*) n FROM audit WHERE kind='claimed'").get().n, 1);
});
