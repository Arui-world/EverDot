import type { DatabaseSync } from "node:sqlite";

export function migrateGoals(db: DatabaseSync) {
  if (!db.isTransaction) throw Error("migration outside transaction");
  const before = db.prepare("SELECT count(*) n FROM event").get()?.n;
  db.exec(`
 CREATE TABLE goal(
 id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES binding(session), principal TEXT NOT NULL,dot TEXT NOT NULL,chat TEXT NOT NULL,
 authority INTEGER NOT NULL, spec TEXT NOT NULL, created INTEGER NOT NULL, changed INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('ready','running','waiting_input','waiting_approval','waiting_device','paused','completed','stopped','cancelled')),
 reason TEXT, origin TEXT, revision INTEGER NOT NULL DEFAULT 1, generation INTEGER NOT NULL DEFAULT 1,
 ordinal INTEGER NOT NULL DEFAULT 1, due INTEGER, todo TEXT,
 runs INTEGER NOT NULL DEFAULT 0 CHECK(runs BETWEEN 0 AND 10000),
 proposals INTEGER NOT NULL DEFAULT 0 CHECK(proposals IN (0,1)),
 used INTEGER NOT NULL DEFAULT 0 CHECK(used>=0), reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved>=0),
 CHECK(used+reserved<=json_extract(spec,'$.maxCostMicroCny')),CHECK(runs<=json_extract(spec,'$.maxRuns'))
 ) STRICT;
 CREATE INDEX goal_due ON goal(state,due);
 CREATE TABLE goal_command(authority INTEGER,kind TEXT,key TEXT,payload TEXT NOT NULL,goal TEXT NOT NULL REFERENCES goal(id), revision INTEGER NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(authority,kind,key)) STRICT;
 CREATE TABLE goal_history(seq INTEGER PRIMARY KEY,goal TEXT NOT NULL REFERENCES goal(id),at INTEGER NOT NULL,state TEXT NOT NULL,revision INTEGER NOT NULL,reason TEXT,UNIQUE(goal,revision)) STRICT;
 CREATE TABLE goal_step(
 event TEXT PRIMARY KEY REFERENCES event(id),goal TEXT NOT NULL REFERENCES goal(id),ordinal INTEGER NOT NULL,due INTEGER NOT NULL,deadline INTEGER NOT NULL,
 phase TEXT NOT NULL DEFAULT 'pending',marker TEXT UNIQUE,fileId TEXT,root INTEGER,
 started INTEGER,finished INTEGER,answer INTEGER,record TEXT,digest TEXT,confirmed TEXT,confirmedAt INTEGER,
 UNIQUE(goal,ordinal)) STRICT;
 CREATE TABLE goal_request(
 id INTEGER PRIMARY KEY REFERENCES attempt(id),event TEXT NOT NULL REFERENCES goal_step(event),generation INTEGER NOT NULL,writer INTEGER NOT NULL,
 digest TEXT NOT NULL,state TEXT NOT NULL,maximum INTEGER NOT NULL CHECK(maximum>=0),cost INTEGER,receipt TEXT,
 CHECK(cost IS NULL OR cost BETWEEN 0 AND maximum)) STRICT;
 CREATE INDEX goal_requests ON goal_request(event,state);
 CREATE TABLE goal_delivery(
 event TEXT PRIMARY KEY REFERENCES outbox(event),goal TEXT NOT NULL UNIQUE REFERENCES goal(id),authority INTEGER NOT NULL,
 manifest TEXT NOT NULL,digest TEXT NOT NULL) STRICT;
 CREATE TRIGGER goal_definition BEFORE UPDATE OF session,principal,dot,chat,authority,spec,created,id ON goal BEGIN SELECT RAISE(ABORT,'immutable goal'); END;
 CREATE TRIGGER goal_event BEFORE UPDATE OF goal,event,ordinal,due,deadline ON goal_step BEGIN SELECT RAISE(ABORT,'immutable mapping'); END;
 CREATE TRIGGER goal_keep_mapping BEFORE DELETE ON goal_step BEGIN SELECT RAISE(ABORT,'immutable mapping'); END;
 CREATE TRIGGER goal_confirmation BEFORE UPDATE OF confirmed,confirmedAt ON goal_step WHEN OLD.confirmed IS NOT NULL BEGIN SELECT RAISE(ABORT,'immutable confirmation'); END;
 CREATE TRIGGER goal_record BEFORE UPDATE OF answer,record,digest ON goal_step WHEN OLD.record IS NOT NULL BEGIN SELECT RAISE(ABORT,'immutable record'); END;
 CREATE TRIGGER goal_created AFTER INSERT ON goal BEGIN
 INSERT INTO goal_history(goal,at,state,revision,reason) VALUES(NEW.id,NEW.changed,NEW.state,NEW.revision,NEW.reason); END;
 CREATE TRIGGER goal_transition AFTER UPDATE OF revision ON goal BEGIN
 INSERT INTO goal_history(goal,at,state,revision,reason) VALUES(NEW.id,NEW.changed,NEW.state,NEW.revision,NEW.reason); END;
 CREATE TRIGGER goal_terminal AFTER UPDATE OF state ON goal WHEN NEW.state IN ('cancelled','stopped') BEGIN
 UPDATE approval SET state='invalidated',revision=revision+1 WHERE state IN ('pending','approved') AND id IN
 (SELECT i.id FROM intent i JOIN goal_step s ON i.event=s.event WHERE s.goal=NEW.id);
 -- An explicit revoke closes its effect in the P2 decision transaction.
 UPDATE effect SET status='closed',version=version+1 WHERE NEW.reason<>'revoked' AND status='ready' AND id IN
 (SELECT i.id FROM intent i JOIN goal_step s ON i.event=s.event WHERE s.goal=NEW.id);
 END;
 CREATE TRIGGER goal_authority AFTER UPDATE OF authority ON installation WHEN OLD.authority<>NEW.authority BEGIN
 UPDATE goal SET state='stopped',reason='authority',due=NULL,todo=NULL,revision=revision+1,generation=generation+1,changed=CAST(unixepoch('subsec')*1000 AS INTEGER)
 WHERE authority<>NEW.authority AND state NOT IN ('cancelled','completed','stopped');
 UPDATE delivery SET state='blocked_authority',finished=CAST(unixepoch('subsec')*1000 AS INTEGER)
 WHERE state='started' AND event IN (SELECT event FROM goal_delivery WHERE authority<>NEW.authority);
 INSERT INTO audit(event,actor,kind,at) SELECT d.event,'system','blocked_authority',CAST(unixepoch('subsec')*1000 AS INTEGER)
 FROM goal_delivery d JOIN outbox o ON o.event=d.event WHERE d.authority<>NEW.authority AND o.state NOT IN ('delivered','blocked_authority');
 UPDATE outbox SET state='blocked_authority' WHERE state<>'delivered' AND event IN (SELECT event FROM goal_delivery WHERE authority<>NEW.authority);
 END;
 CREATE TRIGGER goal_decided AFTER UPDATE OF state ON approval WHEN NEW.state IN ('denied','expired','revoked') BEGIN
 UPDATE goal SET state='stopped',reason=NEW.state,due=NULL,todo=NULL,generation=generation+1,revision=revision+1,
 changed=(SELECT observed FROM installation WHERE id=1)
 WHERE state NOT IN ('completed','cancelled','stopped') AND id=(SELECT s.goal FROM goal_step s JOIN intent i ON i.event=s.event WHERE i.id=NEW.id);
 END;
 `);
  if (
    before !== db.prepare("SELECT count(*) n FROM event").get()?.n ||
    db.prepare("PRAGMA foreign_key_check").get()
  )
    throw Error("goal migration failed");
  db.exec("PRAGMA user_version=7");
}
