import { restoreSchema6 } from "./fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, writeFileSync, linkSync } from "node:fs";
import { join } from "node:path";
import { local, proposal, keys } from "./private.mjs";
import { fixture } from "./fixture.mjs";
import { openControl } from "../../dist/apps/server/src/control.js";
import { reserveLog } from "../../dist/packages/worker/src/log.js";
import { vault } from "../../dist/packages/evidence/src/vault.js";
import { logLimit } from "../../dist/packages/core/src/approval.js";
test("AC01.1 P2 C1 and C2 repeat, C3 consumes once", (t) => {
  const { source, book, job, writer, decide, card, invoke, artifact } = proposal(t);
  assert.equal(book.propose(job, source, writer.check).id, card.id);
  assert.equal(invoke(), "blocked");
  assert.equal(decide().state, "approved");
  assert.equal(decide().duplicate, true);
  assert.equal(decide("deny"), false);
  let effects = 0;
  const observe = (p) => {
    if (p === "effect") effects++;
  };
  assert.equal(invoke(source, observe), "confirmed");
  assert.equal(invoke(source, observe), "confirmed");
  assert.equal(effects, 1);
  assert.equal(decide("revoke", "second", 2), false);
  assert.equal(book.verify(book.byId(card.id)).text, source.text);
  assert.ok(!readFileSync(artifact, "utf8").includes(source.text));
});
test("AC01.3 P2 C2 commit failure and withdrawal win before claim", (t) => {
  const { db, decide, invoke, artifact } = proposal(t);
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON effect BEGIN SELECT RAISE(ABORT,'fault'); END");
  assert.throws(() => decide());
  assert.equal(db.prepare("SELECT state FROM approval").get().state, "pending");
  db.exec("DROP TRIGGER fail");
  decide();
  assert.equal(decide("revoke", "b", 2).state, "revoked");
  assert.equal(invoke(), "blocked");
  assert.ok(!existsSync(artifact));
});
test("AC01.4 P2 competing C1 cannot reuse event after rejection", (t) => {
  const { connect, book, job, writer, source, decide, card } = proposal(t);
  const other = connect();
  assert.equal(
    other.approvals.propose(job, { ...source, task: 13, call: "2" }, writer.check),
    null,
  );
  assert.equal(decide("deny").state, "denied");
  assert.equal(book.propose(job, { ...source, task: 14 }, writer.check), null);
  assert.equal(other.db.prepare("SELECT count(*) n FROM intent").get().n, 1);
  assert.equal(decide("approve", "b", 2), false);
  assert.equal(decide("approve", "c", 1, "other"), null);
  assert.equal(book.byId(card.id).state, "denied");
});
test("AC02.4 P2 revoke between effect and ledger, original writer must exit", (t) => {
  const { writer, db, source, invoke, decide, card, connect } = proposal(t);
  decide();
  const peer = connect();
  assert.throws(() =>
    invoke(source, (p) => {
      if (p === "effect") {
        db.exec("UPDATE binding SET enabled=0");
        throw Error("crash");
      }
    }),
  );
  peer.approvals.reconcile();
  assert.equal(peer.approvals.byId(card.id).status, "inflight");
  writer.release();
  peer.approvals.reconcile();
  peer.approvals.reconcile(true);
  assert.equal(peer.approvals.byId(card.id).status, "confirmed");
  assert.equal(peer.authorized(), false);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM audit WHERE kind='private_object:confirmed' AND actor='system'",
      )
      .get().n,
    1,
  );
});
test("AC02.2 P2 missing and inconsistent receipts cannot resolve an interrupted attempt", (t) => {
  const { writer, source, invoke, decide, card, book, artifact } = proposal(t);
  decide();
  assert.throws(() =>
    invoke(source, (p) => {
      if (p === "claimed") throw Error("crash");
    }),
  );
  writer.release();
  book.reconcile();
  assert.equal(book.byId(card.id).status, "unknown");
  writeFileSync(artifact, "partial");
  book.reconcile(true);
  assert.equal(book.byId(card.id).status, "unknown");
});
for (const n of [65535, 65536])
  test(`AC03.1 P2 actual ${n} byte artifact`, (t) => {
    const text = "汉".repeat(21845) + (n === 65536 ? "\n" : "");
    const { invoke, decide, book, card } = proposal(t, text);
    decide();
    assert.equal(invoke(), "confirmed");
    const verified = book.verify(book.byId(card.id));
    assert.equal(verified.text, text);
    assert.equal(verified.proof.bytes, n);
  });
test("AC03.1 P2 occupied target and hardlink are never overwritten", (t) => {
  const { artifact, config, invoke, decide } = proposal(t);
  const original = join(config.dir, "other");
  writeFileSync(original, "old");
  linkSync(original, artifact);
  decide();
  assert.equal(invoke(), "unknown");
  assert.equal(readFileSync(original, "utf8"), "old");
});
test("AC03.2 P2 wrong keys and replacement never release a result", (t) => {
  const { invoke, decide, book, card, artifact, config } = proposal(t);
  decide();
  invoke();
  const i = book.byId(card.id);
  assert.throws(() => vault(config.dir, keys()).read(i));
  assert.throws(() => book.verify({ ...i, target: card.id }));
  writeFileSync(artifact, "corrupt");
  assert.throws(() => book.verify(i));
  assert.equal(book.byId(card.id).status, "confirmed");
});
test("AC03.3 P2 durable log reservation across connections", (t) => {
  const { store, connect, source, invoke, decide, db } = proposal(t);
  const other = connect();
  const id = source.event;
  assert.ok(reserveLog(store, id, logLimit - 1 - Buffer.byteLength("汉\n")));
  assert.ok(reserveLog(other, id, Buffer.byteLength("汉\n")));
  assert.ok(reserveLog(store, id, 1));
  assert.equal(reserveLog(connect(), id, 1), false);
  assert.deepEqual(
    { ...db.prepare("SELECT used,dropped,omitted FROM diagnostic").get() },
    { used: logLimit, dropped: 1, omitted: 1 },
  );
  decide();
  assert.equal(invoke(), "confirmed");
});
test("AC04.1 P2 immutable modes and migration rollback", (t) => {
  const { config, connections } = fixture(t);
  const s = openControl(config);
  connections.add(s.db);
  restoreSchema6(s.db);
  const id = s.accept({ key: "existing", text: "retained" }).id;
  s.db.exec(
    "DROP TRIGGER authority_change; DROP TABLE diagnostic; DROP TABLE audit; DROP TABLE decision; DROP TABLE effect; DROP TABLE approval; DROP TABLE intent; DROP TABLE installation; PRAGMA user_version=5; CREATE TABLE diagnostic(c);",
  );
  assert.throws(() => openControl(config));
  assert.equal(s.db.prepare("PRAGMA user_version").get().user_version, 5);
  s.db.exec("DROP TABLE diagnostic");
  assert.throws(() => openControl({ ...config, keys: keys() }));
  const migrated = openControl(config);
  connections.add(migrated.db);
  assert.equal(migrated.read()[0].id, id);
  const privateInstance = local(t);
  assert.throws(() => openControl({ ...privateInstance.config, keys: undefined }));
});
