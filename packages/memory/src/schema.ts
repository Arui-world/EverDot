import { randomUUID } from "node:crypto";
import { closeSync, openSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { memoryPolicy } from "../../core/src/memory.js";
export const marker = ".memory-instance";
export function memoryRoot(dir: string, init: boolean) {
  const path = join(dir, marker),
    file = join(dir, "control.db");
  if (init) {
    if (readdirSync(dir).length) throw Error("expected empty directory");
    writeFileSync(path, randomUUID(), { flag: "wx", mode: 0o600, flush: true });
    closeSync(openSync(file, "wx", 0o600));
  }
  const stamp = () =>
    JSON.stringify([
      ...[dir, path, file].map((p) => {
        const st = lstatSync(p, { bigint: true });
        if (
          st.isSymbolicLink() ||
          (p === dir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1n) ||
          (p === path && st.size !== 36n)
        )
          throw Error("unsafe memory instance");
        return [st.dev, st.ino, st.birthtimeNs].join("/");
      }),
      readFileSync(path, "utf8"),
    ]);
  const identity = stamp();
  return { identity, current: () => identity === stamp() };
}
export function setup(db: DatabaseSync, identity: string, init: boolean) {
  if (!db.isTransaction) throw Error("no transaction");
  db.exec(
    "PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE temp.memory_probe USING fts5(words); DROP TABLE temp.memory_probe",
  );
  if (init) {
    db.exec(`
 CREATE TABLE memory_instance(id INTEGER PRIMARY KEY CHECK(id=1),identity TEXT NOT NULL,workspace TEXT UNIQUE NOT NULL,generation INTEGER NOT NULL DEFAULT 1,rules INTEGER NOT NULL DEFAULT 0) STRICT;
 CREATE TABLE memory_change(event TEXT PRIMARY KEY,domain TEXT NOT NULL,authority INTEGER NOT NULL,key TEXT NOT NULL,note TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,secret TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(domain,authority,key)) STRICT;
 CREATE TABLE memory_head(id TEXT PRIMARY KEY,domain TEXT NOT NULL,authority INTEGER NOT NULL,revision INTEGER NOT NULL,disabled TEXT,forgotten INTEGER DEFAULT 0) STRICT;
 CREATE TABLE memory_revision(id TEXT REFERENCES memory_head(id),revision INTEGER,event TEXT NOT NULL UNIQUE REFERENCES memory_change(event),expires INTEGER,PRIMARY KEY(id,revision)) STRICT;
 CREATE TABLE memory_grant(id TEXT PRIMARY KEY REFERENCES memory_change(event),note TEXT NOT NULL,revision INTEGER NOT NULL,purpose TEXT NOT NULL,expires INTEGER NOT NULL,revoked TEXT) STRICT;
 CREATE TABLE memory_rule(seq INTEGER PRIMARY KEY,event TEXT UNIQUE NOT NULL REFERENCES memory_change(event),note TEXT NOT NULL,revision INTEGER NOT NULL,expires INTEGER NOT NULL,state TEXT NOT NULL) STRICT;
 CREATE TABLE memory_effect(event TEXT PRIMARY KEY REFERENCES memory_change(event),effectKey TEXT UNIQUE NOT NULL,at INTEGER NOT NULL,receipt TEXT NOT NULL) STRICT;
 CREATE TABLE memory_use(event TEXT PRIMARY KEY REFERENCES goal_step(event),digest TEXT NOT NULL,secret TEXT NOT NULL,at INTEGER NOT NULL,authority INTEGER NOT NULL) STRICT;
 CREATE TABLE memory_access(seq INTEGER PRIMARY KEY,kind TEXT NOT NULL,at INTEGER NOT NULL) STRICT;
 CREATE TRIGGER memory_authority AFTER UPDATE OF authority ON installation WHEN OLD.authority<>NEW.authority BEGIN
 UPDATE memory_instance SET generation=generation+1,rules=rules+1;
 UPDATE memory_grant SET revoked='authority' WHERE revoked IS NULL;
 UPDATE memory_rule SET state='authority' WHERE state='active';
 END;
 PRAGMA user_version=9;`);
    for (const name of ["memory_change", "memory_revision", "memory_effect", "memory_use"])
      for (const op of ["UPDATE", "DELETE"])
        db.exec(
          "CREATE TRIGGER " +
            name +
            "_" +
            op +
            " BEFORE " +
            op +
            " ON " +
            name +
            " BEGIN SELECT RAISE(ABORT,'immutable'); END;",
        );
    db.prepare("INSERT INTO memory_instance(id,identity,workspace) VALUES(1,?,?)").run(
      identity,
      randomUUID(),
    );
    db.prepare("UPDATE installation SET mode=?").run(memoryPolicy);
  }
  const row = db
    .prepare("SELECT workspace FROM memory_instance WHERE id=1 AND identity=?")
    .get(identity);
  if (!row) throw Error("wrong memory root");
  return String(row.workspace);
}
