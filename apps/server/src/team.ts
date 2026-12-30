import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { TeamCommand } from "../../../packages/core/src/team.js";
import { instanceRoot } from "../../../packages/evidence/src/instance.js";
import { hash, vault, type Keys } from "../../../packages/evidence/src/vault.js";
import { transaction, checkKeyRing } from "./control.js";

const schema = `
CREATE TABLE installation(id INTEGER PRIMARY KEY CHECK(id=1),identity TEXT NOT NULL,verifier TEXT NOT NULL,keys TEXT NOT NULL,active TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE dot(id TEXT PRIMARY KEY,name TEXT NOT NULL,role TEXT NOT NULL,private_session TEXT UNIQUE NOT NULL,memory_domain TEXT UNIQUE NOT NULL,enabled INTEGER NOT NULL DEFAULT 1) STRICT;
CREATE TABLE room(id TEXT PRIMARY KEY,name TEXT NOT NULL,workspace TEXT UNIQUE NOT NULL,session TEXT UNIQUE NOT NULL,generation INTEGER NOT NULL DEFAULT 1) STRICT;
CREATE TABLE membership(room TEXT NOT NULL REFERENCES room(id),dot TEXT NOT NULL REFERENCES dot(id),epoch TEXT PRIMARY KEY,joined INTEGER NOT NULL,removed INTEGER) STRICT;
CREATE UNIQUE INDEX current_member ON membership(room,dot) WHERE removed IS NULL;
CREATE TABLE team_event(revision INTEGER PRIMARY KEY,scope TEXT NOT NULL,key TEXT NOT NULL,digest TEXT NOT NULL,action TEXT NOT NULL,target TEXT NOT NULL,at INTEGER NOT NULL,UNIQUE(scope,key)) STRICT;
PRAGMA user_version=10;`;

export type TeamConfig = { dir: string; token: string; keys: Keys };
export function openTeam({ dir, token, keys }: TeamConfig, init = false) {
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(token)) throw Error("invalid owner");
  const { identifiers } = vault(dir, keys);
  const active = keys.active;
  const verifier = hash(token);
  const root = instanceRoot(dir, init, ".collaboration-instance");
  const db = new DatabaseSync(`${pathToFileURL(join(dir, "control.db")).href}?mode=rw`);
  function revision() {
    if (!root.current() || db.prepare("PRAGMA user_version").get()?.user_version !== 10)
      throw Error("wrong instance");
    const row = db
      .prepare(
        "SELECT revision FROM installation WHERE id=1 AND identity=? AND verifier=? AND active=?",
      )
      .get(root.identity, verifier, active);
    if (!row || !Number.isSafeInteger(row.revision)) throw Error("invalid binding");
    checkKeyRing(db, identifiers, false);
    return row.revision as number;
  }
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
    transaction(db, () => {
      if (init) {
        db.exec(schema);
        db.prepare(
          "INSERT INTO installation(id,identity,verifier,keys,active) VALUES(1,?,?,?,?)",
        ).run(root.identity, verifier, JSON.stringify(identifiers), active);
      }
      revision();
    });
  } catch (e) {
    db.close();
    throw e;
  }
  function read() {
    return transaction(db, () => ({
      version: revision(),
      dots: db.prepare("SELECT id,name,role,enabled FROM dot ORDER BY rowid").all(),
      groups: db.prepare("SELECT id,name,generation FROM room ORDER BY rowid").all(),
      members: db
        .prepare("SELECT room,dot FROM membership WHERE removed IS NULL ORDER BY rowid")
        .all(),
    }));
  }
  function change(command: TeamCommand) {
    return transaction(db, () => {
      const current = revision();
      const { version, key, action } = command;
      const scope = "id" in command ? command.id : "team";
      const digest = hash(JSON.stringify(command));
      const previous = db
        .prepare("SELECT revision,digest,target FROM team_event WHERE scope=? AND key=?")
        .get(scope, key);
      if (previous)
        return previous.digest === digest
          ? { id: previous.target, version: previous.revision, duplicate: true }
          : null;
      if (current !== version) return null;
      const id = "id" in command ? command.id : randomUUID();
      const next = current + 1;
      switch (command.action) {
        case "createDot":
          db.prepare(
            "INSERT INTO dot(id,name,role,private_session,memory_domain) VALUES(?,?,?,?,?)",
          ).run(id, command.name, command.role, randomUUID(), randomUUID());
          break;
        case "createGroup":
          db.prepare("INSERT INTO room(id,name,workspace,session) VALUES(?,?,?,?)").run(
            id,
            command.name,
            randomUUID(),
            randomUUID(),
          );
          break;
        case "disable":
          if (!db.prepare("UPDATE dot SET enabled=0 WHERE id=? AND enabled=1").run(id).changes)
            return null;
          db.prepare(
            "UPDATE room SET generation=generation+1 WHERE id IN (SELECT room FROM membership WHERE dot=? AND removed IS NULL)",
          ).run(id);
          db.prepare("UPDATE membership SET removed=? WHERE dot=? AND removed IS NULL").run(
            next,
            id,
          );
          break;
        case "join":
        case "remove": {
          if (
            !db
              .prepare("SELECT 1 FROM room,dot WHERE room.id=? AND dot.id=? AND dot.enabled=1")
              .get(id, command.dot)
          )
            return null;
          const result =
            command.action === "join"
              ? db
                  .prepare(
                    "INSERT INTO membership(room,dot,epoch,joined) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
                  )
                  .run(id, command.dot, randomUUID(), next)
              : db
                  .prepare(
                    "UPDATE membership SET removed=? WHERE room=? AND dot=? AND removed IS NULL",
                  )
                  .run(next, id, command.dot);
          if (!result.changes) return null;
          db.prepare("UPDATE room SET generation=generation+1 WHERE id=?").run(id);
          break;
        }
      }
      db.prepare("INSERT INTO team_event VALUES(?,?,?,?,?,?,?)").run(
        next,
        scope,
        key,
        digest,
        action,
        id,
        Date.now(),
      );
      db.prepare("UPDATE installation SET revision=? WHERE id=1").run(next);
      return { id, version: next, duplicate: false };
    });
  }
  return { db, read, change };
}
