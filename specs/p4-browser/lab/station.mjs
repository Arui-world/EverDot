// Isolated, disposable experiment. The station database is independent of control.db.
import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../../../tests/app/fixture.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
const terms = {
  activity: "garden",
  revision: 1,
  form: 1,
  subject: "guest-a",
  slot: "09:00+08:00",
  capacity: 4,
};
const body = "alias=guest&slot=am";
function connect(file, init = false) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL");
  if (init) {
    db.exec(`
 CREATE TABLE terms(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,definition TEXT NOT NULL);
 CREATE TRIGGER bump BEFORE UPDATE ON terms WHEN NEW.version<>OLD.version+1 BEGIN SELECT RAISE(ABORT,'version'); END;
 CREATE TABLE receipt(key TEXT PRIMARY KEY,intent TEXT NOT NULL,attempt TEXT NOT NULL,version INTEGER NOT NULL,
  conditions TEXT NOT NULL,actual INTEGER NOT NULL,observed TEXT NOT NULL,state TEXT NOT NULL,ref TEXT);
 CREATE TRIGGER no_update BEFORE UPDATE ON receipt BEGIN SELECT RAISE(ABORT,'terminal'); END;
 CREATE TRIGGER no_delete BEFORE DELETE ON receipt BEGIN SELECT RAISE(ABORT,'terminal'); END;
 CREATE TABLE registration(id TEXT PRIMARY KEY,key TEXT UNIQUE REFERENCES receipt(key),subject TEXT,activity TEXT,UNIQUE(subject,activity));`);
    db.prepare("INSERT INTO terms VALUES(1,1,?)").run(JSON.stringify(terms));
  }
  const current = () => db.prepare("SELECT * FROM terms").get();
  const lookup = (key) => db.prepare("SELECT * FROM receipt WHERE key=?").get(key);
  function issue() {
    const { version, definition } = current();
    return {
      version,
      conditions: hash(definition),
      key: randomUUID(),
      attempt: randomUUID(),
      body,
    };
  }
  function receive(request) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const intent = hash(JSON.stringify(request));
      const prior = lookup(request.key);
      if (prior) {
        if (prior.intent !== intent) throw Error("conflict");
        db.exec("COMMIT");
        return prior;
      }
      const { version, definition } = current(),
        observed = hash(definition),
        effective = JSON.parse(definition);
      const duplicate = db
        .prepare("SELECT 1 FROM registration WHERE activity=? AND subject=?")
        .get(effective.activity, effective.subject);
      const accepted =
        request.version === version &&
        request.conditions === observed &&
        request.body === body &&
        !duplicate;
      const ref = accepted ? randomUUID() : null;
      db.prepare("INSERT INTO receipt VALUES(?,?,?,?,?,?,?,?,?)").run(
        request.key,
        intent,
        request.attempt,
        request.version,
        request.conditions,
        version,
        observed,
        accepted ? "confirmed" : "not_applied",
        ref,
      );
      if (accepted)
        db.prepare("INSERT INTO registration VALUES(?,?,?,?)").run(
          ref,
          request.key,
          effective.subject,
          effective.activity,
        );
      db.exec("COMMIT");
      return lookup(request.key);
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  return {
    db,
    issue,
    receive,
    lookup,
    change: (v) =>
      db.prepare("UPDATE terms SET version=version+1,definition=?").run(JSON.stringify(v)),
  };
}

for (const change of [null, { form: 2 }, { slot: "10:00+08:00" }, { subject: "guest-b" }]) {
  test(
    "AC01.3 station transaction and restart " + (change ? Object.keys(change)[0] : "control"),
    (t) => {
      const { config, connections } = fixture(t);
      const file = join(config.dir, "station.db");
      const a = connect(file, true),
        b = connect(file);
      connections.add(a.db);
      connections.add(b.db);
      const frozen = a.issue();
      if (change) b.change({ ...terms, ...change });
      a.receive(frozen); // lose response, then close both processes' connections
      a.db.close();
      b.db.close();
      const after = connect(file);
      connections.add(after.db);
      const terminal = after.lookup(frozen.key);
      assert.equal(terminal.state, change ? "not_applied" : "confirmed");
      assert.equal(terminal.attempt, frozen.attempt);
      assert.equal(terminal.intent, hash(JSON.stringify(frozen)));
      assert.equal(terminal.actual, change ? 2 : 1);
      after.change(terms);
      assert.deepEqual(after.receive(frozen), terminal);
      assert.throws(() => after.receive({ ...frozen, attempt: "other" }), /conflict/);
      assert.throws(() => after.db.exec("DELETE FROM receipt"), /terminal/);
      assert.equal(after.db.prepare("SELECT count(*) n FROM registration").get().n, change ? 0 : 1);
    },
  );
}

test("AC03.2 isolate old attempts and reject mismatched action provenance before dispatch", () => {
  const routes = new Map(),
    done = new Set(),
    hits = [];
  function allow(dot, goal, generation, endpoint, tab) {
    const key = JSON.stringify([dot, goal]);
    if (routes.has(key)) throw Error("old context present");
    const owner = Object.freeze({ key, generation, endpoint, tab, attempt: randomUUID() });
    routes.set(key, owner);
    return owner;
  }
  function dispatch(peer, owner, request) {
    if (
      routes.get(owner.key) !== owner ||
      peer !== owner.endpoint ||
      request.tab !== owner.tab ||
      request.attempt !== owner.attempt ||
      done.has(owner.attempt)
    )
      return false;
    done.add(owner.attempt);
    hits.push(owner.attempt);
    return true;
  }
  const first = allow("dot", "one", 1, "a", "tab1"),
    other = allow("dot", "two", 1, "b", "tab2");
  assert.equal(dispatch("b", first, other), false);
  assert.throws(() => allow("dot", "one", 2, "c", "tab3"), /old context/);
  routes.delete(first.key);
  const current = allow("dot", "one", 2, "c", "tab3");
  assert.equal(dispatch("a", first, first), false);
  assert.equal(dispatch("a", current, current), false);
  assert.equal(dispatch("c", current, first), false);
  assert.ok(dispatch("c", current, current));
  assert.equal(dispatch("c", current, current), false);
  assert.ok(dispatch("b", other, other));
  assert.deepEqual(hits, [current.attempt, other.attempt]);
});
