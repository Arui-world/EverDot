import type { WindowsSubmission } from "./windows-mcp.js";
import { sign, type KeyObject } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { deviceMessage, type DevicePermit } from "../../core/src/device.js";

// No platform input methods. The host must supply a verified channel and a
// synchronous, target-bound adapter. Never queue an input or hand back a usable token.
export type NodeBinding = {
  owner: string;
  session: string;
  device: string;
  pairing: number;
  connection: string;
};
type Channel = {
  connected(): boolean;
  matches(p: DevicePermit): boolean;
  redeem(p: DevicePermit, signature: string): Promise<boolean>;
};
const localGuards = new WeakSet<object>();
export function isDeviceGuard(value: object) {
  return localGuards.has(value);
}
export function deviceGuard(
  db: DatabaseSync,
  binding: NodeBinding,
  key: KeyObject,
  channel: Channel,
  wall = Date.now,
  elapsed = () => performance.now(),
) {
  if (key.asymmetricKeyType !== "ed25519" || key.type !== "private")
    throw Error("node key required");
  const identity = JSON.stringify([
    binding.owner,
    binding.session,
    binding.device,
    binding.pairing,
  ]);
  const connection = binding.connection;
  db.exec(`CREATE TABLE IF NOT EXISTS node_guard(
 id INTEGER PRIMARY KEY CHECK(id=1),identity TEXT NOT NULL,lease INTEGER NOT NULL,
 observed INTEGER NOT NULL,stopped INTEGER NOT NULL) STRICT;
 CREATE TABLE IF NOT EXISTS node_action(
 operation TEXT PRIMARY KEY,lease INTEGER NOT NULL UNIQUE, digest TEXT NOT NULL,
 state TEXT NOT NULL,signature TEXT) STRICT;
 CREATE UNIQUE INDEX IF NOT EXISTS node_busy ON node_action((1)) WHERE state<>'recorded';`);
  db.prepare("INSERT OR IGNORE INTO node_guard VALUES(1,?,0,0,0)").run(identity);
  if (db.prepare("SELECT identity FROM node_guard").get()?.identity !== identity)
    throw Error("different device");
  function takeover() {
    db.exec("UPDATE node_guard SET stopped=1");
    return !db.prepare("SELECT 1 FROM node_action WHERE state<>'recorded'").get();
  }
  function receipt(operation: string) {
    return (
      db
        .prepare("SELECT signature FROM node_action WHERE operation=? AND state='recorded'")
        .get(operation)?.signature ?? null
    );
  }
  async function use(
    input: DevicePermit,
    apply: (p: DevicePermit) => string | WindowsSubmission,
    ready?: (p: DevicePermit) => boolean,
  ) {
    const p = structuredClone(input);
    Object.freeze(p.task);
    Object.freeze(p);
    const message = deviceMessage("redeem", p, "");
    const start = wall(),
      since = elapsed(),
      limit = Math.min(p.task.expires, p.deadline);
    const valid = () => {
      const now = wall(),
        delta = elapsed() - since;
      // Even a rejection before node_action exists must survive a clock rollback.
      // Persist only the crossed deadline, never move the time watermark backwards.
      if (start >= limit || now >= limit || start + delta >= limit) {
        db.prepare("UPDATE node_guard SET observed=max(observed,?)").run(limit);
        return false;
      }
      return (
        Number.isSafeInteger(start) &&
        Number.isSafeInteger(now) &&
        Number.isFinite(delta) &&
        delta >= 0 &&
        now >= start &&
        channel.connected() &&
        channel.matches(p) &&
        !db.prepare("SELECT 1 FROM node_guard WHERE stopped=1 OR observed>?").get(now)
      );
    };
    if (
      connection !== p.connection ||
      identity !== JSON.stringify([p.owner, p.session, p.task.device, p.task.pairing]) ||
      !Number.isSafeInteger(p.lease) ||
      !Number.isSafeInteger(limit) ||
      !valid()
    )
      return false;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (
        db
          .prepare("SELECT 1 FROM node_action WHERE state<>'recorded' OR operation=?")
          .get(p.operation) ||
        !db
          .prepare(
            "UPDATE node_guard SET lease=?,observed=? WHERE stopped=0 AND lease<? AND observed<=?",
          )
          .run(p.lease, start, p.lease, start).changes
      ) {
        db.exec("ROLLBACK");
        return false;
      }
      db.prepare("INSERT INTO node_action VALUES(?,?,?,'pending',NULL)").run(
        p.operation,
        p.lease,
        p.digest,
      );
      db.exec("COMMIT");
    } catch (e) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw e;
    }
    const signature = sign(null, Buffer.from(message), key).toString("base64");
    if (!(await channel.redeem(p, signature)) || !valid()) return false;
    if (
      !db
        .prepare(`UPDATE node_action SET state='started' WHERE operation=? AND state='pending'
 AND EXISTS(SELECT 1 FROM node_guard WHERE lease=? AND stopped=0)`)
        .run(p.operation, p.lease).changes ||
      !valid() ||
      (ready && (!ready(p) || !valid()))
    )
      return false;
    const submission = apply(p);
    // A transport may await only the acknowledgement of the call just
    // submitted. A callback returning an async function or Promise is invalid.
    const result = typeof submission === "string" ? submission : await submission.completion;
    if (typeof result !== "string" || !/^[0-9a-f]{64}$/.test(result)) throw Error("unknown effect");
    const signed = sign(null, Buffer.from(deviceMessage("receipt", p, result)), key).toString(
      "base64",
    );
    db.prepare(
      "UPDATE node_action SET signature=?,state='recorded' WHERE operation=? AND state='started'",
    ).run(signed, p.operation);
    return true;
  }
  const guard = Object.freeze({ takeover, receipt, use });
  localGuards.add(guard);
  return guard;
}
