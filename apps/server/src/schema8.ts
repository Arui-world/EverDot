import { randomUUID } from "node:crypto";
import { closeSync, openSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { browserPolicy, browserSite } from "../../../packages/core/src/browser.js";

import { initializeStation } from "../../../packages/browser/src/station.js";
export const browserMarker = ".browser-instance";
function identity(path: string, directory = false) {
  const s = lstatSync(path, { bigint: true });
  if ((directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1n) || s.isSymbolicLink())
    throw Error("unsafe browser file");
  return [s.dev, s.ino].join("/");
}
// Creation is an explicit, one-shot operation. A partial setup stays closed.
// Reopen requires the original marker, root, database and installation row.
export function browserRoot(dir: string, init: boolean) {
  const marker = join(dir, browserMarker),
    file = join(dir, "control.db"),
    site = join(dir, "activity.db");
  if (init) {
    if (readdirSync(dir).length) throw Error("expected empty browser directory");
    writeFileSync(marker, randomUUID(), { flag: "wx", mode: 0o600, flush: true });
    closeSync(openSync(file, "wx", 0o600));
    closeSync(openSync(site, "wx", 0o600));
    initializeStation(site);
  }
  const snapshot = () => {
    const markerId = identity(marker);
    if (lstatSync(marker).size !== 36) throw Error("invalid browser root");
    const id = readFileSync(marker, "utf8");
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("invalid browser marker");
    return JSON.stringify([
      id,
      markerId,
      identity(dir, true),
      identity(file),
      browserPolicy,
      browserSite,
      "local",
      identity(site),
    ]);
  };
  const binding = snapshot();
  return {
    binding,
    site,
    instance: String(JSON.parse(binding)[0]),
    current: () => snapshot() === binding,
  };
}

export function setupBrowser(db: DatabaseSync, binding: string) {
  if (!db.isTransaction) throw Error("initialization outside control transaction");
  db.exec(`
 CREATE TABLE browser_instance(id INTEGER PRIMARY KEY CHECK(id=1),binding TEXT NOT NULL) STRICT;
 CREATE TABLE browser_action(
   id TEXT PRIMARY KEY, event TEXT NOT NULL REFERENCES goal_step(event), ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 9),
   name TEXT NOT NULL, submission INTEGER NOT NULL, task INTEGER NOT NULL, call TEXT NOT NULL,
   parameters TEXT NOT NULL, page TEXT NOT NULL, conditions TEXT NOT NULL, UNIQUE(event,ordinal), UNIQUE(id,event)
 ) STRICT;
 CREATE TABLE browser_attempt(
   id TEXT PRIMARY KEY,action TEXT NOT NULL,event TEXT NOT NULL, seq INTEGER NOT NULL CHECK(seq BETWEEN 1 AND 24),
   run TEXT NOT NULL REFERENCES run(id), authority INTEGER NOT NULL,generation INTEGER NOT NULL,
   epoch INTEGER NOT NULL,writer INTEGER NOT NULL,execution TEXT NOT NULL,context TEXT NOT NULL,
   expires INTEGER NOT NULL, UNIQUE(event,seq), FOREIGN KEY(action,event) REFERENCES browser_action(id,event)
 ) STRICT;
 CREATE TABLE browser_grant(
  version INTEGER PRIMARY KEY, approval TEXT NOT NULL, stopped INTEGER NOT NULL DEFAULT 0 CHECK(stopped IN(0,1))
 ) STRICT;
 CREATE TRIGGER grant_fixed BEFORE UPDATE ON browser_grant WHEN OLD.version<>NEW.version OR
  OLD.approval<>NEW.approval OR OLD.stopped=1 OR NEW.stopped<>1 BEGIN SELECT RAISE(ABORT,'immutable grant'); END;
 CREATE TRIGGER grant_kept BEFORE DELETE ON browser_grant BEGIN SELECT RAISE(ABORT,'retain grant'); END;
 CREATE TABLE browser_meter(
  request INTEGER PRIMARY KEY REFERENCES goal_request(id),version INTEGER NOT NULL REFERENCES browser_grant(version),
  sample TEXT NOT NULL, token TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, size INTEGER NOT NULL,
  provider TEXT UNIQUE,usage TEXT
 ) STRICT;
 CREATE TABLE browser_period(event TEXT PRIMARY KEY REFERENCES goal_step(event),definition TEXT NOT NULL) STRICT;
 CREATE TABLE browser_dispatch(
   attempt TEXT PRIMARY KEY REFERENCES browser_attempt(id),expected TEXT,held TEXT,consumed INTEGER,
   state TEXT NOT NULL DEFAULT 'open' CHECK(state IN('open','selected','discarded')),receipt TEXT,
   effectKey TEXT REFERENCES intent(effectKey),
   CHECK(consumed IS NULL OR (expected IS NOT NULL AND held IS NOT NULL))
 ) STRICT;
 CREATE TRIGGER dispatch_history BEFORE UPDATE ON browser_dispatch WHEN
    OLD.attempt<>NEW.attempt OR OLD.expected IS NOT NEW.expected OR OLD.effectKey IS NOT NEW.effectKey OR
    (OLD.held IS NOT NULL AND OLD.held IS NOT NEW.held) OR
    (OLD.consumed IS NOT NULL AND OLD.consumed IS NOT NEW.consumed) OR
    (OLD.receipt IS NOT NULL AND OLD.receipt IS NOT NEW.receipt) OR
    (OLD.state<>'open' AND NEW.state<>'discarded')
 BEGIN SELECT RAISE(ABORT,'dispatch sealed'); END;
 CREATE TRIGGER keep_dispatch BEFORE DELETE ON browser_dispatch BEGIN SELECT RAISE(ABORT,'retain dispatch'); END;
 CREATE TABLE browser_claim(
   id TEXT PRIMARY KEY REFERENCES effect(id),attempt TEXT UNIQUE NOT NULL REFERENCES browser_dispatch(attempt),
   permit TEXT NOT NULL,at INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE browser_object(
   id TEXT PRIMARY KEY,attempt TEXT NOT NULL UNIQUE REFERENCES browser_attempt(id),
   type TEXT NOT NULL CHECK(type IN ('download','capture')),
   reserved INTEGER NOT NULL CHECK(reserved=CASE type WHEN 'download' THEN 65536 ELSE 2097152 END),
   source TEXT, length INTEGER CHECK(length BETWEEN 1 AND reserved), digest TEXT,
   fileIdentity TEXT, CHECK((source IS NULL AND length IS NULL AND digest IS NULL AND fileIdentity IS NULL)
     OR (source IS NOT NULL AND length IS NOT NULL AND digest IS NOT NULL))
 ) STRICT;
 CREATE TRIGGER object_original BEFORE UPDATE ON browser_object WHEN OLD.fileIdentity IS NOT NULL OR
   OLD.id<>NEW.id OR OLD.attempt<>NEW.attempt OR OLD.type<>NEW.type OR OLD.reserved<>NEW.reserved OR
   (OLD.source IS NOT NULL AND (NEW.source IS NOT OLD.source OR NEW.length IS NOT OLD.length OR NEW.digest IS NOT OLD.digest))
   BEGIN SELECT RAISE(ABORT,'immutable original'); END;
 CREATE TRIGGER retain_object BEFORE DELETE ON browser_object BEGIN SELECT RAISE(ABORT,'retain evidence'); END;
 CREATE TRIGGER browser_only BEFORE INSERT ON goal WHEN json_extract(NEW.spec,'$.result') IS NULL
 OR json_extract(NEW.spec,'$.result') NOT IN ('browser_read','browser_register')
 BEGIN SELECT RAISE(ABORT,'wrong tool family'); END;
 PRAGMA user_version=8;`);
  for (const table of [
    "browser_instance",
    "browser_action",
    "browser_attempt",
    "browser_period",
    "browser_claim",
  ]) {
    for (const op of ["UPDATE", "DELETE"])
      db.exec(
        `CREATE TRIGGER keep_${table}_${op} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'immutable browser record'); END;`,
      );
  }
  db.prepare("UPDATE installation SET mode=? WHERE id=1").run(browserPolicy);
  db.prepare("INSERT INTO browser_instance VALUES(1,?)").run(binding);
}
export function verifyBrowser(db: DatabaseSync, binding: string) {
  const row = db.prepare("SELECT binding FROM browser_instance WHERE id=1").get();
  if (row?.binding !== binding || db.prepare("PRAGMA foreign_key_check").get())
    throw Error("wrong browser installation");
  db.prepare("SELECT effectKey FROM browser_dispatch LIMIT 0").all();
  for (const table of [
    "browser_grant",
    "browser_meter",
    "browser_action",
    "browser_attempt",
    "browser_object",
    "browser_dispatch",
    "browser_period",
    "browser_claim",
  ])
    db.prepare(`SELECT * FROM ${table} LIMIT 0`).all();
}
