import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { TeamCommand } from "../../../packages/core/src/team.js";
import { instanceRoot } from "../../../packages/evidence/src/instance.js";
import { hash, vault, type Keys } from "../../../packages/evidence/src/vault.js";
import { transaction, checkKeyRing } from "./control.js";
import { collaborationSchema } from "./collaboration-schema.js";
import { imSchema } from "../../../packages/channels/src/im.js";
import { collaboration } from "../../../packages/worker/src/collaboration.js";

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
  const objects = vault(dir, keys);
  const { identifiers } = objects;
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
      const extra = `${collaborationSchema}\n${imSchema}`;
      const names = db
        .prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
        .all()
        .map((item) => item.name);
      const original = [
        "installation",
        "dot",
        "room",
        "membership",
        "current_member",
        "team_event",
      ];
      if (names.length === original.length && original.every((name) => names.includes(name)))
        db.exec(extra);
      else
        for (const match of extra.matchAll(/IF NOT EXISTS (\w+)/g)) {
          if (!match[1] || !names.includes(match[1]))
            throw Error("incomplete collaboration schema");
        }
    });
  } catch (e) {
    db.close();
    throw e;
  }
  function read() {
    return transaction(db, () => ({
      version: revision(),
      guests: db
        .prepare(
          "SELECT room,platform,tenant,subject FROM guest WHERE removed IS NULL ORDER BY rowid",
        )
        .all(),
      dots: db.prepare("SELECT id,name,role,enabled FROM dot ORDER BY rowid").all(),
      groups: db
        .prepare(`SELECT r.id,r.name,r.generation,coalesce(p.tools,1) AS tools,b.mention,b.epoch FROM room r
      LEFT JOIN room_policy p ON p.room=r.id LEFT JOIN im_link l ON l.room=r.id AND l.enabled=1 AND l.generation=r.generation
      LEFT JOIN im_binding b ON b.epoch=l.epoch ORDER BY r.rowid`)
        .all(),
      references: db
        .prepare(
          "SELECT f.room,f.source FROM room_reference f JOIN room r ON r.id=f.room AND r.generation=f.generation ORDER BY f.rowid",
        )
        .all(),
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
        case "roomPolicy": {
          const row = db.prepare("SELECT generation FROM room WHERE id=?").get(id);
          if (!row) return null;
          const mode = command.setting;
          if (mode === "mention" || mode === "automatic") {
            if (command.generation !== row.generation || !command.epoch) return null;
            if (
              !db
                .prepare(
                  "UPDATE im_binding SET mention=? WHERE epoch=? AND epoch IN (SELECT epoch FROM im_link WHERE room=? AND generation=? AND enabled=1)",
                )
                .run(Number(mode === "mention"), command.epoch, id, Number(row.generation)).changes
            )
              return null;
          } else {
            db.prepare("INSERT OR REPLACE INTO room_policy VALUES(?,?,?)").run(
              id,
              randomUUID(),
              Number(mode === "allow"),
            );
          }
          break;
        }
        case "attach":
        case "detach": {
          const result =
            command.action === "attach"
              ? db
                  .prepare(
                    `INSERT OR IGNORE INTO room_reference SELECT t.room,t.generation,t.id FROM transcript t JOIN room r ON r.id=t.room AND r.generation=t.generation WHERE t.room=? AND t.id=? AND t.kind IN ('observation','excerpt')`,
                  )
                  .run(id, command.source)
              : db
                  .prepare("DELETE FROM room_reference WHERE room=? AND source=?")
                  .run(id, command.source);
          if (!result.changes) return null;
          break;
        }
        case "configure":
          if (
            !db
              .prepare("UPDATE dot SET name=?,role=? WHERE id=? AND enabled=1")
              .run(command.name, command.role, id).changes
          )
            return null;
          break;
        case "inviteGuest":
        case "removeGuest": {
          if (!db.prepare("SELECT 1 FROM room WHERE id=?").get(id)) return null;
          const args = [id, command.platform, command.tenant, command.subject];
          const result =
            command.action === "inviteGuest"
              ? db
                  .prepare(
                    "INSERT INTO guest(epoch,room,platform,tenant,subject) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
                  )
                  .run(randomUUID(), ...args)
              : db
                  .prepare(
                    "UPDATE guest SET removed=? WHERE room=? AND platform=? AND tenant=? AND subject=? AND removed IS NULL",
                  )
                  .run(next, ...args);
          if (!result.changes) return null;
          db.prepare("UPDATE room SET generation=generation+1 WHERE id=?").run(id);
          break;
        }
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
  return {
    db,
    read,
    change,
    work: collaboration(db, dir, (fn) => transaction(db, fn), revision, objects),
  };
}
