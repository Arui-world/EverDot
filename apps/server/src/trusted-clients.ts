import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { hash } from "../../../packages/evidence/src/vault.js";
import { currentAuthority } from "../../../packages/worker/src/goals.js";
import type { deviceStore } from "./control.js";

// Supplied only by the trusted launcher holding the exclusive active instance.
// The owner console is a separate OS-protected channel, never an HTTP route.
export type LoginHost = {
  instance: string;
  principal: string;
  generation: number;
  origin: string;
  current(db: DatabaseSync): boolean;
  exclusive(origin: string): boolean;
  owner(): boolean;
};
const minute = 60_000;
const day = 24 * 60 * minute;
export const lifetime = Object.freeze({ request: 2 * minute, idle: 7 * day, absolute: 30 * day });
const secret = () => randomBytes(32).toString("hex");
const schema = `
CREATE TABLE login_host (
 id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, generation INTEGER NOT NULL,
 observed INTEGER NOT NULL
) STRICT;
CREATE TABLE login_request (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, proof TEXT UNIQUE NOT NULL, code TEXT NOT NULL,
 expires INTEGER NOT NULL, state TEXT NOT NULL
) STRICT;
CREATE TABLE login_client (
 id TEXT PRIMARY KEY REFERENCES login_request(id), kind TEXT NOT NULL, verifier TEXT UNIQUE,
 issued INTEGER NOT NULL, last INTEGER NOT NULL, expires INTEGER NOT NULL,
 state TEXT NOT NULL
) STRICT;
CREATE TABLE login_audit (
 seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, action TEXT NOT NULL, subject TEXT NOT NULL
) STRICT;
CREATE TABLE login_limit (
 action TEXT PRIMARY KEY, start INTEGER NOT NULL, attempts INTEGER NOT NULL
) STRICT;`;

export type LoginProof = { token: string; context?: string; csrf?: string };
type Client = { id: string; kind: string; last: number; expires: number; state: string };
function deadline(client: Client) {
  return Math.min(client.expires, client.last + lifetime.idle);
}
function csrf(token: string) {
  return hash(`login-csrf/${token}`);
}
export function trustedClients(
  store: ReturnType<typeof deviceStore>,
  host: LoginHost,
  initialize = false,
  clock = Date.now,
) {
  const { db, session } = store;
  const { origin, instance, principal, generation } = host;
  const url = new URL(origin);
  const authority = currentAuthority(db);
  const scope = JSON.stringify(["device", origin, instance, principal, authority]);
  if (
    url.origin !== origin ||
    url.protocol !== "https:" ||
    isIP(url.hostname) ||
    !url.hostname.includes(".") ||
    url.hostname.endsWith(".") ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    instance !== session ||
    db.prepare("SELECT principal FROM binding WHERE id=1").get()?.principal !== principal
  )
    throw Error("invalid login host");
  function active() {
    if (
      !store.authorized() ||
      currentAuthority(db) !== authority ||
      generation !== host.generation ||
      origin !== host.origin ||
      instance !== host.instance ||
      principal !== host.principal ||
      host.current(db) !== true ||
      host.exclusive(origin) !== true
    )
      throw Error("inactive login host");
  }
  function audit(at: number, action: string, subject: string) {
    db.prepare("INSERT INTO login_audit(at,action,subject) VALUES(?,?,?)").run(at, action, subject);
  }
  function cancelAll(now: number) {
    db.exec(
      "UPDATE login_request SET state='cancelled', code='' WHERE state IN ('pending','approved'); UPDATE login_client SET state='revoked',verifier=NULL WHERE state='active'",
    );
    audit(now, "reset", "host");
  }
  store.write(() => {
    active();
    const now = clock();
    if (!Number.isSafeInteger(now) || now < 0) throw Error("unsafe time");
    if (initialize) {
      if (host.owner() !== true) throw Error("owner required");
      db.exec(schema);
      db.prepare("INSERT INTO login_host VALUES(1,?,?,?)").run(scope, generation, now);
      audit(now, "init", "host");
    }
    const meta = db.prepare("SELECT * FROM login_host WHERE id=1").get();
    if (
      !meta ||
      meta.scope !== scope ||
      Number(meta.generation) > generation ||
      Number(meta.observed) > now
    )
      throw Error("wrong login instance");
    if (meta.generation !== generation) {
      if (host.owner() !== true) throw Error("owner required");
      cancelAll(now);
      db.prepare("UPDATE login_host SET generation=?,observed=? WHERE id=1").run(generation, now);
    }
    active();
  });

  // Commit expired facts even on denied requests. Business callbacks run synchronously
  // inside this same SQLite writer transaction, with a final check before release.
  function stamp() {
    active();
    const now = clock();
    if (
      !Number.isSafeInteger(now) ||
      now < 0 ||
      now > Number.MAX_SAFE_INTEGER - lifetime.absolute ||
      db
        .prepare(
          "UPDATE login_host SET observed=? WHERE id=1 AND scope=? AND generation=? AND observed<=?",
        )
        .run(now, scope, generation, now).changes !== 1
    )
      throw Error("invalid login time or generation");
    return now;
  }
  function expire(now: number) {
    db.prepare(
      "UPDATE login_request SET state='expired', code='' WHERE state IN ('pending','approved') AND expires<=?",
    ).run(now);
    db.prepare(
      "UPDATE login_client SET state='expired',verifier=NULL WHERE state='active' AND (expires<=? OR last<=?)",
    ).run(now, now - lifetime.idle);
  }
  function run<T>(fn: (now: number) => T) {
    return store.write(() => {
      const now = stamp();
      expire(now);
      const result = fn(now);
      active();
      return result;
    });
  }
  function allow(action: string, now: number) {
    db.prepare("DELETE FROM login_limit WHERE action=? AND start<=?").run(action, now - minute);
    return (
      db
        .prepare(`INSERT INTO login_limit VALUES(?,?,1)
      ON CONFLICT(action) DO UPDATE SET attempts=attempts+1 WHERE attempts<20`)
        .run(action, now).changes === 1
    );
  }
  function request(kind: string) {
    if (!["web", "pwa", "electron"].includes(kind)) return null;
    return run((now) => {
      if (!allow("request", now)) return null;
      const id = randomUUID(),
        proof = secret(),
        code = String(randomInt(1_000_000)).padStart(6, "0");
      const expires = now + lifetime.request;
      db.prepare("INSERT INTO login_request VALUES(?,?,?,?,?,'pending')").run(
        id,
        kind,
        hash(proof),
        code,
        expires,
      );
      audit(now, "requested", id);
      return { id, proof, code, expires, instance, origin };
    });
  }
  const owner = {
    pending: () =>
      run(() => {
        if (host.owner() !== true) throw Error("owner required");
        return {
          instance,
          origin,
          requests: db
            .prepare("SELECT id,code,kind,expires FROM login_request WHERE state='pending'")
            .all(),
        };
      }),
    decide: (id: string, code: string, approve: boolean) =>
      run((now) => {
        if (host.owner() !== true || !allow("decide", now) || typeof approve !== "boolean")
          return false;
        const state = approve ? "approved" : "denied";
        const ok =
          db
            .prepare(
              "UPDATE login_request SET state=?, code='' WHERE id=? AND code=? AND state='pending'",
            )
            .run(state, id, code).changes === 1;
        audit(now, ok ? state : "rejected", ok ? id : "host");
        return ok;
      }),
    reset: () =>
      run((now) => {
        if (host.owner() !== true) throw Error("owner required");
        cancelAll(now);
      }),
  };
  function application(id: string, proof: string, action: "status" | "cancel" | "exchange") {
    return run((now) => {
      if (action === "exchange" && !allow("exchange", now)) return null;
      const row = db
        .prepare("SELECT state,kind,expires FROM login_request WHERE id=? AND proof=?")
        .get(id, hash(proof));
      if (!row) return null;
      if (action === "status") return { state: row.state };
      if (action === "cancel") {
        const cancelled = db
          .prepare(
            "UPDATE login_request SET state='cancelled', code='' WHERE id=? AND state IN ('pending','approved')",
          )
          .run(id).changes;
        if (cancelled) audit(now, "cancelled", id);
        return { state: cancelled ? "cancelled" : row.state };
      }
      if (row.state !== "approved" || typeof row.kind !== "string") return null;
      const token = secret();
      const issued = stamp();
      if (issued >= Number(row.expires)) {
        expire(issued);
        return null;
      }
      db.prepare("UPDATE login_request SET state='used' WHERE id=?").run(id);
      db.prepare("INSERT INTO login_client VALUES(?,?,?,?,?,?,'active')").run(
        id,
        row.kind,
        hash(token),
        issued,
        issued,
        issued + lifetime.absolute,
      );
      audit(issued, "issued", id);
      return { state: "used", token };
    });
  }

  function access<T>(
    proof: LoginProof,
    mode: "status" | "read" | "write" | "logout",
    fn: (client: Client, now: number) => T,
  ) {
    return run((now) => {
      const client = db
        .prepare(
          "SELECT id,kind,last,expires,state FROM login_client WHERE verifier=? AND state='active'",
        )
        .get(hash(proof.token)) as Client | undefined;
      if (
        !client ||
        (mode !== "status" && proof.context !== client.id) ||
        ((mode === "write" || mode === "logout") && proof.csrf !== csrf(proof.token))
      )
        return null;
      db.exec("SAVEPOINT login_check");
      const result = fn(client, now);
      const end = stamp();
      if (end >= deadline(client)) {
        db.exec("ROLLBACK TO login_check; RELEASE login_check");
        expire(end);
        return null;
      }
      db.exec("RELEASE login_check");
      return result;
    });
  }
  function revoke(id: string, now: number, self: boolean) {
    const changed = db
      .prepare("UPDATE login_client SET state=?,verifier=NULL WHERE id=? AND state='active'")
      .run(self ? "logged_out" : "revoked", id).changes;
    if (changed) audit(now, self ? "logout" : "revoked", id);
    return { ok: true };
  }
  return {
    owner,
    request,
    application,
    access,
    status: (proof: LoginProof) =>
      access(proof, "status", (client) => ({
        context: client.id,
        kind: client.kind,
        expires: deadline(client),
        csrf: csrf(proof.token),
      })),
    list: (proof: LoginProof) =>
      access(proof, "read", (client) =>
        (
          db
            .prepare("SELECT id,kind,last,expires,state FROM login_client ORDER BY issued,id")
            .all() as Client[]
        ).map((row) => ({ ...row, current: row.id === client.id, expires: deadline(row) })),
      ),
    logout: (proof: LoginProof) =>
      access(proof, "logout", (client, now) => revoke(client.id, now, true)),
    revoke: (proof: LoginProof, id: string) =>
      access(proof, "write", (client, now) => (client.id === id ? null : revoke(id, now, false))),
    activity: (proof: LoginProof) =>
      access(proof, "write", (client, now) => {
        db.prepare("UPDATE login_client SET last=? WHERE id=?").run(now, client.id);
        return { expires: Math.min(now + lifetime.idle, client.expires) };
      }),
  };
}
