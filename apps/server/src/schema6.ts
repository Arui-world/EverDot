import type { DatabaseSync } from "node:sqlite";
import { policy } from "../../../packages/core/src/approval.js";

export function migrate(db: DatabaseSync, fresh: boolean, enabled: boolean) {
  if (!db.isTransaction || (!fresh && enabled)) throw Error("private mode needs a new database");
  const before = db.prepare("SELECT count(*) n FROM event").get()?.n;
  db.exec(`
 CREATE TABLE installation(
   id INTEGER PRIMARY KEY CHECK(id=1),mode TEXT NOT NULL,authority INTEGER NOT NULL DEFAULT 1,
   observed INTEGER NOT NULL DEFAULT 0,keys TEXT NOT NULL DEFAULT '{}'
 ) STRICT;
 CREATE TABLE intent(
   id TEXT PRIMARY KEY,event TEXT NOT NULL UNIQUE REFERENCES event(id),
   origin TEXT NOT NULL REFERENCES run(id),session TEXT NOT NULL REFERENCES binding(session),
   principal TEXT NOT NULL,dot TEXT NOT NULL,chat TEXT NOT NULL,authority INTEGER NOT NULL,
   submission INTEGER NOT NULL,task INTEGER NOT NULL,assistant INTEGER NOT NULL,call TEXT NOT NULL,
   target TEXT NOT NULL UNIQUE,effectKey TEXT NOT NULL UNIQUE,
   created INTEGER NOT NULL,expires INTEGER NOT NULL,digest TEXT NOT NULL,secret TEXT NOT NULL
 ) STRICT;
 CREATE TRIGGER immutable BEFORE UPDATE ON intent BEGIN SELECT RAISE(ABORT,'immutable'); END;
 CREATE TRIGGER retain BEFORE DELETE ON intent BEGIN SELECT RAISE(ABORT,'immutable'); END;
 CREATE TABLE approval(
   id TEXT PRIMARY KEY REFERENCES intent(id),revision INTEGER NOT NULL DEFAULT 1,state TEXT NOT NULL,
   parked INTEGER NOT NULL DEFAULT 0
 ) STRICT;
 CREATE TABLE effect(
   id TEXT PRIMARY KEY REFERENCES intent(id),status TEXT NOT NULL,run TEXT REFERENCES run(id),
   claimed INTEGER,result TEXT,version INTEGER NOT NULL DEFAULT 0,checkRequested INTEGER NOT NULL DEFAULT 0
 ) STRICT;
 CREATE TABLE decision(
   key TEXT PRIMARY KEY,id TEXT NOT NULL REFERENCES intent(id),principal TEXT NOT NULL,authority INTEGER NOT NULL,
   action TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,at INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE audit(
   seq INTEGER PRIMARY KEY,event TEXT NOT NULL REFERENCES event(id),run TEXT REFERENCES run(id),
   actor TEXT NOT NULL,kind TEXT NOT NULL,at INTEGER NOT NULL
 ) STRICT;
 CREATE INDEX audit_event ON audit(event,seq);
 CREATE TABLE diagnostic(
   event TEXT PRIMARY KEY REFERENCES event(id),used INTEGER NOT NULL DEFAULT 0,
   dropped INTEGER NOT NULL DEFAULT 0,omitted INTEGER NOT NULL DEFAULT 0
 ) STRICT;
 CREATE TRIGGER authority_change AFTER UPDATE OF enabled,verifier,principal,dot,chat ON binding
 WHEN NEW.enabled<>OLD.enabled OR NEW.verifier<>OLD.verifier OR NEW.principal<>OLD.principal
 OR NEW.dot<>OLD.dot OR NEW.chat<>OLD.chat BEGIN
 UPDATE installation SET authority=authority+1;
 INSERT INTO audit(event,actor,kind,at)
 SELECT i.event,'system','authority_changed',CAST(unixepoch('subsec')*1000 AS INTEGER)
 FROM intent i JOIN approval a ON a.id=i.id WHERE a.state IN ('pending','approved');
 UPDATE approval SET state='invalidated',revision=revision+1 WHERE state IN ('pending','approved');
 UPDATE effect SET status='closed',version=version+1 WHERE status='ready';
 END;
 PRAGMA user_version=6;
 `);
  db.prepare("INSERT INTO installation(id,mode) VALUES(1,?)").run(enabled ? policy : "readonly");
  if (
    db.prepare("PRAGMA foreign_key_check").get() ||
    before !== db.prepare("SELECT count(*) n FROM event").get()?.n
  )
    throw Error("migration failed");
}
