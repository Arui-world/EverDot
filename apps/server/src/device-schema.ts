import type { DatabaseSync } from "node:sqlite";
import { devicePolicy } from "../../../packages/core/src/device.js";

// Fresh isolated instances only. The ordinary server rejects this version.
export function setupDevices(db: DatabaseSync) {
  if (!db.isTransaction || db.prepare("PRAGMA user_version").get()?.user_version !== 7)
    throw Error("device initialization");
  db.exec(`
 CREATE TABLE device(
   id TEXT PRIMARY KEY, authority INTEGER NOT NULL, pairing INTEGER NOT NULL,
   publicKey TEXT NOT NULL UNIQUE, connection TEXT, lease INTEGER NOT NULL DEFAULT 0
 ) STRICT;
 CREATE TABLE device_challenge(
   nonce TEXT PRIMARY KEY, kind TEXT NOT NULL, device TEXT NOT NULL, pairing INTEGER NOT NULL,
   authority INTEGER NOT NULL, expires INTEGER NOT NULL, previous TEXT
 ) STRICT;
 CREATE TABLE device_call(
   event TEXT PRIMARY KEY REFERENCES goal_step(event), goal TEXT UNIQUE NOT NULL REFERENCES goal(id),
   operation TEXT UNIQUE NOT NULL, device TEXT NOT NULL REFERENCES device(id), pairing INTEGER NOT NULL,
   authority INTEGER NOT NULL, request TEXT NOT NULL, requestHash TEXT NOT NULL,
   digest TEXT NOT NULL, secret TEXT NOT NULL, expires INTEGER NOT NULL,
   approved INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0,
   connection TEXT, lease INTEGER, deadline INTEGER, redeemed INTEGER NOT NULL DEFAULT 0,
   status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('ready','unknown','confirmed','closed')),
   proof TEXT, UNIQUE(authority,request)
 ) STRICT;
 CREATE UNIQUE INDEX single_input ON device_call(device) WHERE status='unknown';
 CREATE TRIGGER device_immutable BEFORE UPDATE OF event,goal,operation,device,pairing,authority,
   request,requestHash,digest,secret,expires ON device_call BEGIN SELECT RAISE(ABORT,'immutable device intent'); END;
 CREATE TRIGGER device_stopped AFTER UPDATE OF state ON goal WHEN NEW.state IN ('cancelled','stopped') BEGIN
  UPDATE device_call SET revoked=1,status=CASE WHEN status='ready' THEN 'closed' ELSE status END WHERE goal=NEW.id;
 END;
 CREATE TRIGGER device_authority AFTER UPDATE OF authority ON installation BEGIN
  DELETE FROM device_challenge;
  UPDATE device SET connection=NULL;
 END;
 PRAGMA user_version=11;
 `);
  db.prepare("UPDATE installation SET mode=? WHERE id=1").run(devicePolicy);
}
