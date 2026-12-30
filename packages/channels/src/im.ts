import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { parseMessage } from "../../core/src/message.js";

export const platforms = [
  "feishu",
  "telegram",
  "dingtalk",
  "qq",
  "wechat",
  "discord",
  "whatsapp",
] as const;
export type Platform = (typeof platforms)[number];
type Route = {
  platform: Platform;
  tenant: string;
  bot: string;
  chat: string;
  kind: "group" | "private";
};
type Range = { earliest: number; latest: number };
export type Binding = Route & {
  guests?: string[];
  sender: string;
  actor: string;
  workspace: string;
  audience: string;
  boundary: Range;
};
export type VerifiedMessage = Route & {
  sender: string;
  audience: string;
  thread: string;
  message: string;
  event: string;
  mentions: string[];
  text: string;
  time: Range;
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const route = (r: Route) => JSON.stringify([r.platform, r.tenant, r.bot, r.kind, r.chat]);
const valid = (r: Range) =>
  Number.isSafeInteger(r.earliest) &&
  Number.isSafeInteger(r.latest) &&
  r.earliest >= 0 &&
  r.earliest <= r.latest;
const supported = (p: Platform) => p === "feishu" || p === "telegram" || p === "dingtalk";
export function created(platform: Platform, stamp: number, uncertainty: number) {
  if (
    !supported(platform) ||
    !Number.isSafeInteger(stamp) ||
    !Number.isSafeInteger(uncertainty) ||
    uncertainty < 0
  )
    throw Error();
  const unit = platform === "telegram" ? 1000 : 1;
  const range = {
    earliest: stamp * unit - uncertainty,
    latest: stamp * unit + unit - 1 + uncertainty,
  };
  if (!valid(range)) throw Error();
  return range;
}
export const imSchema = `CREATE TABLE IF NOT EXISTS im_binding(route TEXT PRIMARY KEY,epoch TEXT UNIQUE NOT NULL,config TEXT NOT NULL,code TEXT,expires INTEGER NOT NULL,tries INTEGER NOT NULL,paired INTEGER NOT NULL,mention INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS im_control(route TEXT NOT NULL,message TEXT NOT NULL,event TEXT NOT NULL,UNIQUE(route,message),UNIQUE(route,event)) STRICT;
CREATE TABLE IF NOT EXISTS im_inbox(id TEXT PRIMARY KEY,route TEXT NOT NULL,epoch TEXT NOT NULL,event TEXT NOT NULL,message TEXT NOT NULL,digest TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(route,message),UNIQUE(route,event)) STRICT;
CREATE TABLE IF NOT EXISTS im_outbox(id TEXT PRIMARY KEY REFERENCES im_inbox(id),epoch TEXT NOT NULL,content TEXT NOT NULL,state TEXT NOT NULL,receipt TEXT) STRICT`;
// Only a trusted adapter can supply a proof. No public HTTP route accepts this structure.
export function imAdapter<T>(
  db: DatabaseSync,
  verify: (input: T) => VerifiedMessage | null,
  clock = Date.now,
) {
  function check() {
    if (!db.isTransaction) throw Error("transaction required");
  }
  function bind(b: Binding, code?: string) {
    check();
    if (
      !supported(b.platform) ||
      !["private", "group"].includes(b.kind) ||
      !valid(b.boundary) ||
      ![b.sender, b.bot, b.chat, b.tenant, b.actor, b.audience, b.workspace].every(
        (x) => typeof x === "string" && x.length > 0,
      )
    )
      throw Error();
    const pair = b.platform !== "feishu" && b.kind === "private";
    if (pair && (!code || code.length < 16)) throw Error("pair required");
    const epoch = randomUUID();
    db.prepare("INSERT INTO im_binding VALUES(?,?,?,?,?,0,?,1)").run(
      route(b),
      epoch,
      JSON.stringify(b),
      pair ? hash(epoch + code) : null,
      clock() + 300000,
      b.kind === "group" ? 1 : 0,
    );
    return epoch;
  }
  function receive(raw: T) {
    check();
    const m = verify(raw);
    if (
      !m ||
      !supported(m.platform) ||
      ![m.message, m.event, m.sender].every((v) => typeof v === "string" && v.length > 0) ||
      typeof m.thread !== "string" ||
      !Array.isArray(m.mentions) ||
      !valid(m.time) ||
      !parseMessage({ key: "im", text: m.text })
    )
      return null;
    const key = route(m),
      row = db.prepare("SELECT * FROM im_binding WHERE route=?").get(key);
    if (!row) return null;
    const b: Binding = JSON.parse(String(row.config));
    if (
      (b.sender !== m.sender && !(b.kind === "group" && b.guests?.includes(m.sender))) ||
      m.sender === m.bot ||
      m.audience !== b.audience ||
      m.time.earliest <= b.boundary.latest
    )
      return null;
    if (
      db
        .prepare("SELECT 1 FROM im_control WHERE route=? AND (message=? OR event=?)")
        .get(key, m.message, m.event)
    )
      return null;
    if (!row.paired) {
      if (
        db
          .prepare("SELECT 1 FROM im_inbox WHERE route=? AND (message=? OR event=?)")
          .get(key, m.message, m.event)
      )
        return null;
      if (b.platform !== "feishu") {
        if (clock() >= Number(row.expires) || Number(row.tries) >= 5) return null;
        db.prepare("UPDATE im_binding SET tries=tries+1 WHERE route=?").run(key);
        if (!m.text.startsWith("/pair ") || hash(String(row.epoch) + m.text.slice(6)) !== row.code)
          return null;
      }
      db.prepare("INSERT INTO im_control VALUES(?,?,?)").run(key, m.message, m.event);
      db.prepare("UPDATE im_binding SET paired=1,code=NULL WHERE route=?").run(key);
      return "paired";
    }
    if (m.text.startsWith("/pair") || m.text.startsWith("/require_mention")) return null;
    if (
      b.kind === "group" &&
      (m.mentions.length ? m.mentions.length !== 1 || m.mentions[0] !== b.bot : !!row.mention)
    )
      return null;
    const body = JSON.stringify(m),
      digest = hash(body);
    const prior = db
      .prepare("SELECT * FROM im_inbox WHERE route=? AND (message=? OR event=?)")
      .all(key, m.message, m.event);
    if (prior.length)
      return prior.length === 1 && prior[0]?.digest === digest && prior[0]?.epoch === row.epoch
        ? "duplicate"
        : null;
    const id = randomUUID();
    db.prepare("INSERT INTO im_inbox VALUES(?,?,?,?,?,?,?)").run(
      id,
      key,
      String(row.epoch),
      m.event,
      m.message,
      digest,
      body,
    );
    return id;
  }
  function setMention(epoch: string, required: boolean) {
    check();
    return (
      db
        .prepare(
          "UPDATE im_binding SET mention=? WHERE epoch=? AND json_extract(config,'$.kind')='group'",
        )
        .run(Number(required), epoch).changes === 1
    );
  }
  function unbind(epoch: string) {
    check();
    db.prepare("DELETE FROM im_binding WHERE epoch=?").run(epoch);
  }
  function preview(id: string, text: string) {
    check();
    const row = db
      .prepare(
        "SELECT i.* FROM im_inbox i JOIN im_binding b ON i.route=b.route AND i.epoch=b.epoch WHERE i.id=? AND NOT EXISTS(SELECT 1 FROM im_outbox WHERE id=i.id)",
      )
      .get(id);
    if (!row || !parseMessage({ key: "im", text })) return null;
    const original: VerifiedMessage = JSON.parse(String(row.body));
    return JSON.stringify({
      id,
      epoch: row.epoch,
      route: row.route,
      thread: original.thread,
      audience: original.audience,
      text,
    });
  }
  function reserve(id: string, text: string, approval: (exact: string) => boolean) {
    const exact = preview(id, text);
    if (!exact || !approval(exact)) return null;
    db.prepare("INSERT INTO im_outbox VALUES(?,?,?,'unknown',NULL)").run(
      id,
      JSON.parse(exact).epoch,
      exact,
    );
    return exact;
  }
  return { bind, unbind, setMention, receive, reserve, preview };
}
