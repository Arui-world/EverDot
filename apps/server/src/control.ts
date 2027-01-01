import { memory as createMemory } from "../../../packages/memory/src/store.js";
import { memoryPolicy } from "../../../packages/core/src/memory.js";
import { marker, memoryRoot, setup } from "../../../packages/memory/src/schema.js";
import {
  goalView,
  prepareViews,
  prepareMemorySources,
} from "../../../packages/worker/src/goal-results.js";
import { verifyOriginal } from "../../../packages/runtime/src/goal-store.js";
import type { GoalRow } from "../../../packages/worker/src/goals.js";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { browserMarker, browserRoot, setupBrowser, verifyBrowser } from "./schema8.js";
import { browserVault } from "../../../packages/evidence/src/browser-vault.js";
import { browserPolicy } from "../../../packages/core/src/browser.js";
import { readdirSync, lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { migrateGoals } from "./schema7.js";
import { migrate } from "./schema6.js";
import { ledger } from "../../../packages/worker/src/ledger.js";
import { vault, type Keys } from "../../../packages/evidence/src/vault.js";
import { policy } from "../../../packages/core/src/approval.js";
import { admission, type Message } from "../../../packages/core/src/message.js";
import { setupDevices } from "./device-schema.js";
import { devicePolicy } from "../../../packages/core/src/device.js";

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

export function checkKeyRing(db: DatabaseSync, current: Record<string, string>, register: boolean) {
  const trusted = JSON.parse(
    db.prepare("SELECT keys FROM installation WHERE id=1").get()?.keys as string,
  );
  for (const [id, value] of Object.entries(trusted)) {
    if (!Object.hasOwn(current, id) || current[id] !== value) throw Error("missing or changed key");
  }
  if (register) {
    db.prepare("UPDATE installation SET keys=? WHERE id=1").run(JSON.stringify(current));
  } else if (Object.keys(current).length !== Object.keys(trusted).length) {
    throw Error("unregistered key");
  }
}

const schema = `
 CREATE TABLE binding (
  id INTEGER PRIMARY KEY CHECK(id=1), principal TEXT NOT NULL, dot TEXT NOT NULL,
  chat TEXT NOT NULL, session TEXT UNIQUE NOT NULL, verifier TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN(0,1))
 ) STRICT;
 CREATE TABLE event (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, box INTEGER NOT NULL REFERENCES binding(id),
  client_key TEXT NOT NULL, input TEXT NOT NULL, created INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN('pending','claimed','done','failed','review')),
  error TEXT, epoch INTEGER, submission INTEGER, duplicates INTEGER DEFAULT 0 NOT NULL,
  UNIQUE(box,client_key)
 ) STRICT;
 CREATE INDEX waiting ON event(box,seq) WHERE state NOT IN ('done','failed');
 PRAGMA user_version=1;`;

export type Config = {
  dir: string;
  token: string;
  principal: string;
  dot: string;
  chat: string;
  keys?: Keys;
  auditor?: { token: string; expires: number; content: boolean; session: string };
};
export function openControl(config: Config) {
  return connect(config);
}
export function openBrowserControl(config: Config, initialize = false) {
  if (!config.keys || typeof initialize !== "boolean") throw Error("browser keys required");
  return connect(config, initialize);
}
export function openMemoryControl(config: Config, init = false) {
  if (!config.keys) throw Error("memory keys required");
  return connect(config, undefined, init);
}
// Not registered by main.ts. Only the device worker may use this store.
export function deviceStore(config: Config, initialize = false) {
  if (!config.keys || typeof initialize !== "boolean") throw Error("device keys required");
  const objects = vault(config.dir, config.keys);
  const { db, session, authorized, write, verifyOriginal } = connect(
    config,
    undefined,
    undefined,
    initialize,
  );
  return { db, session, authorized, write, verifyOriginal, objects, deviceMode: true as const };
}
function connect(config: Config, initialize?: boolean, memoryInit?: boolean, deviceInit?: boolean) {
  const { dir, token, principal, dot, chat } = config;
  if (readdirSync(dir).includes(".collaboration-instance"))
    throw Error("collaboration instance only");
  if (
    !dir ||
    ![principal, dot, chat].every(
      (x) => typeof x === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(x),
    ) ||
    typeof token !== "string" ||
    !/^[a-zA-Z0-9_-]{32,128}$/.test(token)
  )
    throw Error("Invalid private configuration");
  const verifier = createHash("sha256").update(token).digest("hex");
  const objects = config.keys ? vault(dir, config.keys) : undefined;
  if (initialize === undefined && readdirSync(dir).includes(browserMarker))
    throw Error("browser instance only");
  if (memoryInit === undefined && readdirSync(dir).includes(marker))
    throw Error("memory instance only");
  const memoryDir = memoryInit === undefined ? undefined : memoryRoot(dir, memoryInit);
  let workspace = "";
  const browser = initialize === undefined ? undefined : browserRoot(dir, initialize);
  if (objects) {
    const names = readdirSync(dir);
    if (names.length && !names.includes("control.db"))
      throw Error("private directory is not empty");
    if (names.includes("control.db")) {
      const stat = lstatSync(join(dir, "control.db"));
      if (!stat.isFile() || stat.nlink !== 1) throw Error("unsafe control file");
    }
  }
  const path = join(dir, "control.db");
  const devices = deviceInit !== undefined;
  if (deviceInit && readdirSync(dir).length) throw Error("new device directory required");
  const db = new DatabaseSync(
    browser || memoryDir || deviceInit === false ? `${pathToFileURL(path).href}?mode=rw` : path,
  );
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;");
    const session = transaction(db, () => {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (devices && version !== (deviceInit ? 0 : 11)) throw Error("wrong device schema");
      if (memoryDir && version !== (memoryInit ? 0 : 9)) throw Error("wrong memory schema");
      if (browser && version !== (initialize ? 0 : 8)) throw Error("incompatible browser database");
      if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
        db.exec(schema);
        db.prepare(
          "INSERT INTO binding(id,principal,dot,chat,session,verifier) VALUES(1,?,?,?,?,?)",
        ).run(principal, dot, chat, randomUUID(), verifier);
      } else if (
        typeof version !== "number" ||
        version < 1 ||
        version > (devices ? 11 : memoryDir ? 9 : browser ? 8 : 7)
      )
        throw Error("Incompatible control database");
      if (version === 0 || version === 1)
        db.exec(`
        CREATE TABLE inbox(box INTEGER PRIMARY KEY REFERENCES binding(id), owner TEXT,
            epoch INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL DEFAULT 0) STRICT;
        INSERT INTO inbox(box) VALUES(1);
        CREATE TABLE run(id TEXT PRIMARY KEY, event TEXT NOT NULL REFERENCES event(id),
            owner TEXT NOT NULL, epoch INTEGER NOT NULL, started INTEGER NOT NULL, UNIQUE(event,epoch)) STRICT;
        PRAGMA user_version=2;`);
      if (version < 3)
        db.exec(`
        CREATE TABLE writer(session TEXT PRIMARY KEY REFERENCES binding(session),
          generation INTEGER NOT NULL, run TEXT NOT NULL REFERENCES run(id)) STRICT;
        PRAGMA user_version=3;`);
      if (version < 4)
        db.exec(`
       ALTER TABLE event ADD COLUMN task INTEGER;
       ALTER TABLE run ADD COLUMN phase TEXT;
       CREATE TABLE attempt (
          id INTEGER PRIMARY KEY,event TEXT NOT NULL REFERENCES event(id),
          run TEXT NOT NULL REFERENCES run(id),started INTEGER NOT NULL,
          finished INTEGER, state TEXT NOT NULL,reason TEXT NOT NULL
       ) STRICT;
       CREATE INDEX by_event ON attempt(event);
       PRAGMA user_version=4;`);
      if (version < 5)
        db.exec(`
        CREATE TABLE outbox(
          event TEXT PRIMARY KEY REFERENCES event(id), session TEXT NOT NULL REFERENCES binding(session),
          answer TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'awaiting',
          attempts INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
          created INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE delivery(
          event TEXT NOT NULL REFERENCES outbox(event), attempt INTEGER NOT NULL,
          state TEXT NOT NULL, started INTEGER NOT NULL, finished INTEGER,
          PRIMARY KEY(event,attempt)
        ) STRICT;
        CREATE TABLE visible(
          event TEXT PRIMARY KEY REFERENCES outbox(event), delivered INTEGER NOT NULL
        ) STRICT;
        CREATE VIEW messages AS SELECT e.seq,e.box,e.id,e.client_key,e.input,
          CASE WHEN e.state='done' THEN COALESCE(o.state,'review') ELSE e.state END state,
          CASE WHEN o.state='failed' THEN 'delivery_failed' ELSE e.error END error,
          CASE WHEN o.state='delivered' AND v.event IS NOT NULL THEN o.answer END answer
          FROM event e JOIN binding b ON e.box=b.id
          LEFT JOIN outbox o ON e.id=o.event AND o.session=b.session
          LEFT JOIN visible v ON o.event=v.event;
        PRAGMA user_version=5;`);
      if (version < 6) migrate(db, version === 0, !!objects);
      if (version < 7) migrateGoals(db);
      if (deviceInit) setupDevices(db);
      if (memoryDir) workspace = setup(db, memoryDir.identity, !!memoryInit);
      if (browser) {
        if (initialize) setupBrowser(db, browser.binding);
        verifyBrowser(db, browser.binding);
      }
      if (
        db.prepare("SELECT mode FROM installation WHERE id=1").get()?.mode !==
        (devices
          ? devicePolicy
          : memoryDir
            ? memoryPolicy
            : browser
              ? browserPolicy
              : objects
                ? policy
                : "readonly")
      )
        throw Error("mode mismatch");
      const row = db
        .prepare(
          "SELECT session FROM binding WHERE id=1 AND principal=? AND dot=? AND chat=? AND verifier=?",
        )
        .get(principal, dot, chat, verifier);
      if (objects)
        checkKeyRing(
          db,
          objects.identifiers,
          devices ? !!deviceInit : memoryDir ? !!memoryInit : !browser || !!initialize,
        );
      if (!row || typeof row.session !== "string" || !/^[a-f0-9-]{36}$/.test(row.session))
        throw Error("Binding mismatch");
      return row.session;
    });
    if (db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal")
      throw Error("WAL unavailable");
    function prepareSources(events: string[]): () => boolean {
      return prepareMemorySources(store, events);
    }
    const memory =
      objects && memoryDir
        ? createMemory(db, objects, session, workspace, prepareSources)
        : undefined;
    function authorized() {
      if (memoryDir && !memoryDir.current()) return false;
      if (browser && !browser.current()) return false;
      return !!db
        .prepare(
          "SELECT 1 FROM binding WHERE id=1 AND enabled=1 AND session=? AND principal=? AND dot=? AND chat=? AND verifier=?",
        )
        .get(session, principal, dot, chat, verifier);
    }
    function accept(msg: Message) {
      if (browser) return null;
      return transaction(db, () => {
        if (!authorized()) return null;
        const existing = db
          .prepare("SELECT id,state,input FROM messages WHERE box=1 AND client_key=?")
          .get(msg.key);
        const decision = admission(existing?.input as string | undefined, msg.text);
        if (decision === "conflict") return { kind: decision } as const;
        if (existing) {
          db.prepare("UPDATE event SET duplicates=duplicates+1 WHERE box=1 AND client_key=?").run(
            msg.key,
          );
          return { kind: "duplicate", id: existing.id, state: existing.state } as const;
        }
        const id = randomUUID();
        db.prepare("INSERT INTO event(box,id,client_key,input,created) VALUES(1,?,?,?,?)").run(
          id,
          msg.key,
          msg.text,
          Date.now(),
        );
        return { kind: "new", id, state: "pending" } as const;
      });
    }
    const store = {
      memory,
      db,
      session,
      verifyOriginal: (row: Record<string, unknown>) =>
        verifyOriginal(join(dir, `${session}.sqlite`), session, row),
      browser:
        browser && config.keys ? { ...browser, vault: browserVault(dir, config.keys) } : undefined,
      approvals:
        objects && !devices
          ? ledger(db, (fn) => transaction(db, fn), session, objects, browser, memory)
          : undefined,
      authorized,
      write: <T>(fn: () => T) => transaction(db, fn),
    };
    function read(id?: string) {
      const evidence = prepareViews(store, id ?? null, true);
      db.exec(memory ? "BEGIN IMMEDIATE" : "BEGIN");
      try {
        memory?.tick();
        if (!authorized()) return null;
        const select = objects
          ? `SELECT m.seq,m.id,m.input,CASE WHEN x.status IN ('unknown','inflight') THEN x.status
          WHEN a.state='pending' THEN 'waiting_approval' ELSE m.state END state,m.error,m.answer,
          i.id approval,x.status effect,coalesce(o.state,'not_delivered') delivery
          FROM messages m LEFT JOIN intent i ON i.event=m.id LEFT JOIN approval a ON a.id=i.id
          LEFT JOIN effect x ON x.id=i.id LEFT JOIN outbox o ON o.event=m.id WHERE m.box=1 AND NOT EXISTS (SELECT 1 FROM goal_step s WHERE s.event=m.id)${memory ? " AND NOT EXISTS(SELECT 1 FROM memory_change WHERE event=m.id)" : ""}`
          : "SELECT seq,id,input,state,error,answer FROM messages WHERE box=1 AND NOT EXISTS (SELECT 1 FROM goal_step s WHERE s.event=messages.id)";
        const finals = db
          .prepare(
            `SELECT e.id AS event,e.seq,g.* FROM visible v JOIN outbox o ON o.event=v.event JOIN goal_delivery d ON d.event=o.event JOIN goal g ON g.id=d.goal JOIN event e ON e.id=v.event,installation i,binding b WHERE g.authority=i.authority AND d.authority=i.authority AND g.principal=b.principal AND g.session=b.session AND g.dot=b.dot AND g.chat=b.chat AND o.state='delivered' AND (? IS NULL OR e.id=?) ORDER BY e.seq`,
          )
          .all(id ?? null, id ?? null)
          .flatMap((row) => {
            const view = goalView(store, row as GoalRow, evidence.get(String(row.id)));
            return "answer" in view && view.answer
              ? [
                  {
                    seq: row.seq,
                    id: row.event,
                    input: view.objective,
                    state: "delivered",
                    answer: view.answer,
                  },
                ]
              : [];
          });
        const ordinary =
          id === undefined
            ? db.prepare(`${select} ORDER BY ${objects ? "m.seq" : "seq"}`).all()
            : db.prepare(`${select} AND ${objects ? "m.id" : "id"}=?`).all(id);
        memory?.tick();
        return [...ordinary, ...finals]
          .sort((a, b) => Number(a.seq) - Number(b.seq))
          .map(({ seq: _seq, ...message }) => message);
      } finally {
        db.exec("COMMIT");
      }
    }
    return { ...store, accept, read };
  } catch (err) {
    db.close();
    throw err;
  }
}
export type Control = ReturnType<typeof openControl>;
