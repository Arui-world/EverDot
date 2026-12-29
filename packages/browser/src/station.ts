import { randomUUID, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { lstatSync } from "node:fs";
import type { BrowserGoal } from "../../core/src/browser.js";
import { browserSite } from "../../core/src/browser.js";
import { objectLimit } from "../../core/src/browser-manifest.js";
import { hash } from "../../evidence/src/vault.js";
import { render } from "./template.js";

export const origin = "http://activity.invalid";
export type Registration = Extract<BrowserGoal, { result: "browser_register" }>;
export type Conditions = {
  site: string;
  activity: string;
  version: number;
  form: number;
  revision: number;
  subjects: Record<string, string>;
  slots: Record<string, string>;
  capacity: number;
  eligible: boolean;
  summary: string;
  template: string;
  notice?: { area: "body" | "form" | "link" | "hidden" | "download" | "banner"; text: string };
};
export type Permit = {
  key: string;
  site: string;
  attempt: string;
  intent: string;
  conditions: string;
  version: number;
  activity: string;
  subject: string;
  body: string;
  dot: string;
};
export type Receipt = Permit & {
  actual: number;
  observed: string;
  state: "confirmed" | "not_applied";
  ref: string | null;
  reason: string | null;
};

export function formBody(spec: Registration) {
  return new URLSearchParams([
    ["alias", spec.alias],
    ["slot", spec.slot],
  ]).toString();
}
export function freezeForm(spec: Registration, c: Conditions) {
  if (
    c.activity !== spec.activityId ||
    !c.eligible ||
    !c.subjects[spec.alias] ||
    !c.slots[spec.slot]
  )
    throw Error("ineligible");
  return JSON.stringify({
    site: c.site,
    activity: c.activity,
    version: c.version,
    form: c.form,
    subject: c.subjects[spec.alias],
    alias: spec.alias,
    slot: spec.slot,
    time: c.slots[spec.slot],
    conditions: hash(JSON.stringify(c)),
    method: "POST",
    url: `${origin}/join/${c.activity}`,
    encoding: "application/x-www-form-urlencoded",
    button: "Join",
    body: formBody(spec),
  });
}

function current(db: DatabaseSync, id: string): Conditions {
  const row = db.prepare("SELECT version,definition FROM activity WHERE id=?").get(id);
  if (!row) throw Error("unknown activity");
  const value = JSON.parse(String(row.definition)) as Conditions;
  if (value.site !== browserSite || value.version !== row.version || value.activity !== id)
    throw Error("wrong station");
  return value;
}
export function initializeStation(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE activity(id TEXT PRIMARY KEY,version INTEGER NOT NULL,definition TEXT NOT NULL) STRICT;
 CREATE TRIGGER new_version BEFORE UPDATE ON activity WHEN NEW.version<>OLD.version+1 OR OLD.id<>NEW.id
 BEGIN SELECT RAISE(ABORT,'invalid version'); END;
 CREATE TRIGGER retain_activity BEFORE DELETE ON activity BEGIN SELECT RAISE(ABORT,'retain activity'); END;
 CREATE TABLE terminal(key TEXT PRIMARY KEY,permit TEXT NOT NULL,receipt TEXT NOT NULL) STRICT;
 CREATE TABLE registration(ref TEXT PRIMARY KEY,key TEXT UNIQUE NOT NULL REFERENCES terminal(key),
  activity TEXT NOT NULL,subject TEXT NOT NULL,UNIQUE(activity,subject)) STRICT;
 PRAGMA user_version=1;`);
    for (const table of ["terminal", "registration"])
      for (const op of ["UPDATE", "DELETE"])
        db.exec(
          `CREATE TRIGGER keep_${table}_${op} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'sealed'); END;`,
        );
    for (const activity of ["garden", "museum"]) {
      const c: Conditions = {
        site: browserSite,
        activity,
        version: 1,
        revision: 1,
        form: 1,
        subjects: { guest: "guest-a", visitor: "guest-b" },
        slots: { am: "09:00–10:00 UTC+08", pm: "15:00–16:00 UTC+08" },
        capacity: 2,
        eligible: true,
        summary: `Activity: ${activity}\nBring your registration reference.\n`,
        template: "activity-v1",
      };
      db.prepare("INSERT INTO activity VALUES(?,1,?)").run(activity, JSON.stringify(c));
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
export function station(file: string) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw Error("unsafe station");
  const db = new DatabaseSync(`${pathToFileURL(file).href}?mode=rw`);
  db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL");
  if (db.prepare("PRAGMA user_version").get()?.user_version !== 1) {
    db.close();
    throw Error("unknown station");
  }
  function identity() {
    const other = lstatSync(file, { bigint: true });
    if (!other.isFile() || other.nlink !== 1n || stat.dev !== other.dev || stat.ino !== other.ino)
      throw Error("wrong station file");
  }
  function lookup(p: Permit) {
    identity();
    const row = db.prepare("SELECT * FROM terminal WHERE key=?").get(p.key);
    if (!row) return null;
    if (row.permit !== JSON.stringify(p)) throw Error("operation conflict");
    const receipt = JSON.parse(String(row.receipt)) as Receipt;
    const { actual, observed, state, ref, reason, ...original } = receipt;
    const effect = db.prepare("SELECT * FROM registration WHERE key=?").get(p.key);
    if (
      p.site !== browserSite ||
      JSON.stringify(original) !== row.permit ||
      !Number.isSafeInteger(actual) ||
      actual < p.version ||
      !/^[a-f0-9]{64}$/.test(observed)
    )
      throw Error("receipt mismatch");
    if (state === "confirmed") {
      if (
        !effect ||
        effect.ref !== ref ||
        effect.subject !== p.subject ||
        effect.activity !== p.activity ||
        reason !== null ||
        actual !== p.version ||
        observed !== p.conditions
      )
        throw Error("wrong effect");
    } else if (
      state !== "not_applied" ||
      ref !== null ||
      effect ||
      !reason ||
      !["changed", "unavailable", "duplicate"].includes(reason) ||
      (actual !== p.version || observed !== p.conditions) !== (reason === "changed")
    )
      throw Error("unsealed refusal");
    return receipt;
  }
  function commit(p: Permit) {
    identity();
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = lookup(p);
      if (existing) {
        db.exec("COMMIT");
        return existing;
      }
      const c = current(db, p.activity),
        observed = hash(JSON.stringify(c));
      const form = new URLSearchParams(p.body),
        slot = form.get("slot"),
        alias = form.get("alias");
      const occupied = db
        .prepare("SELECT count(*) n FROM registration WHERE activity=?")
        .get(p.activity);
      let reason: string | null = null;
      if (p.site !== c.site) throw Error("wrong station");
      if (c.version !== p.version || observed !== p.conditions) reason = "changed";
      else if (
        !alias ||
        !slot ||
        !Object.hasOwn(c.slots, slot) ||
        !Object.hasOwn(c.subjects, alias) ||
        p.subject !== c.subjects[alias] ||
        p.body !==
          new URLSearchParams([
            ["alias", alias],
            ["slot", slot],
          ]).toString() ||
        !c.eligible ||
        Number(occupied?.n) >= c.capacity
      )
        reason = "unavailable";
      else if (
        db
          .prepare("SELECT 1 FROM registration WHERE activity=? AND subject=?")
          .get(p.activity, p.subject)
      )
        reason = "duplicate";
      const ref = reason ? null : randomUUID();
      const receipt: Receipt = {
        ...p,
        actual: c.version,
        observed,
        state: ref ? "confirmed" : "not_applied",
        ref,
        reason,
      };
      db.prepare("INSERT INTO terminal VALUES(?,?,?)").run(
        p.key,
        JSON.stringify(p),
        JSON.stringify(receipt),
      );
      if (ref)
        db.prepare("INSERT INTO registration VALUES(?,?,?,?)").run(
          ref,
          p.key,
          p.activity,
          p.subject,
        );
      db.exec("COMMIT");
      return receipt;
    } catch (e) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw e;
    }
  }
  // The loopback peer never receives an arbitrary destination or client headers.
  // Each request binds a fresh, single-use host-only ticket before opening the socket.
  async function listen() {
    const tickets = new Map<string, { path: string; permit?: Permit }>();
    const server = createServer(async (req, res) => {
      const token = String(req.headers["x-fixture-ticket"]);
      const ticket = tickets.get(token);
      tickets.delete(token);
      try {
        if (!ticket || req.url !== ticket.path || req.method !== (ticket.permit ? "POST" : "GET"))
          throw Error();
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const data of req) {
          size += data.length;
          if (size > 512) throw Error();
          chunks.push(data);
        }
        const bytes = Buffer.concat(chunks);
        if (!bytes.equals(Buffer.from(ticket.permit?.body ?? ""))) throw Error();
        identity();
        if (ticket.permit) {
          if (
            ticket.path !== `/join/${ticket.permit.activity}` ||
            req.headers["content-type"] !== "application/x-www-form-urlencoded"
          )
            throw Error();
          const receipt = commit(ticket.permit);
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<link rel="icon" href="data:,"><p>${receipt.state}</p>`);
        } else {
          const match = /^\/(garden|museum)\/(list|detail|notes)$/.exec(ticket.path);
          if (!match) throw Error();
          const c = current(db, String(match[1])),
            page = render(c);
          const attachment = match[2] === "notes";
          res.writeHead(
            200,
            attachment
              ? {
                  "Content-Type": "text/plain",
                  "Content-Disposition": "attachment; filename=notes.txt",
                }
              : { "Content-Type": "text/html; charset=utf-8" },
          );
          res.end(attachment ? c.summary : match[2] === "list" ? page.list : page.detail);
        }
      } catch {
        res.writeHead(403);
        res.end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("no endpoint");
    const port = address.port;
    function exchange(path: string, permit?: Permit) {
      const ticket = randomBytes(32).toString("hex");
      tickets.set(ticket, { path, permit });
      return new Promise<Buffer>((resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port,
            agent: false,
            path,
            method: permit ? "POST" : "GET",
            headers: {
              "x-fixture-ticket": ticket,
              ...(permit ? { "content-type": "application/x-www-form-urlencoded" } : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            const limit = path.endsWith("/notes") ? objectLimit.download : 131072;
            let n = 0;
            res.on("data", (data: Buffer) => {
              n += data.length;
              if (n > limit) res.destroy(Error("oversize"));
              else chunks.push(data);
            });
            res.on("error", reject);
            res.on("end", () =>
              res.statusCode === 200
                ? resolve(Buffer.concat(chunks))
                : reject(Error("station rejected")),
            );
          },
        );
        req.on("error", reject);
        req.setTimeout(3000, () => req.destroy(Error("station timeout")));
        req.end(permit?.body);
      }).finally(() => tickets.delete(ticket));
    }
    return { exchange, close: () => server.close() };
  }
  return {
    conditions: (id: string) => {
      identity();
      return current(db, id);
    },
    lookup,
    listen,
    close: () => db.close(),
  };
}
