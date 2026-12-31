import { randomUUID } from "node:crypto";
import { deviceId, deviceChallenge } from "../../core/src/device.js";
import { hash } from "../../evidence/src/vault.js";
import type { Vault } from "../../evidence/src/vault.js";
import { verifyDevice } from "../../runtime/src/device.js";
import { currentAuthority, observe, stopGoal } from "./goals.js";
import type { Store } from "./inbox.js";

export type DeviceStore = Store & { objects: Vault };
export function deviceContext(store: DeviceStore, clock: () => number) {
  const { db, session } = store;
  const binding = db.prepare("SELECT principal,dot,chat FROM binding WHERE session=?").get(session);
  if (!binding) throw Error("missing binding");
  const owner = String(binding.principal),
    dot = String(binding.dot),
    chat = String(binding.chat);
  const authority = currentAuthority(db);
  function tx<T>(fn: (now: number) => T) {
    return store.write(() => {
      if (!store.authorized() || authority !== currentAuthority(db)) throw Error("unauthorized");
      const now = clock();
      observe(db, now);
      return fn(now);
    });
  }
  function peer(device: string) {
    return db.prepare("SELECT * FROM device WHERE id=?").get(device) as
      | {
          id: string;
          publicKey: string;
          pairing: number;
          authority: number;
          connection: string | null;
          lease: number;
        }
      | undefined;
  }
  return { store, db, owner, dot, chat, authority, session, tx, peer };
}
export type DeviceContext = ReturnType<typeof deviceContext>;

export function pairing(ctx: DeviceContext) {
  const { db, owner, authority, session, tx, peer } = ctx;
  const live = new Set<string>();
  function challenge(kind: "pair" | "connect", device: string) {
    if (!deviceId(device) || !["pair", "connect"].includes(kind)) throw Error("invalid challenge");
    return tx((now) => {
      const prior = peer(device);
      if (kind === "connect" && prior?.authority !== authority) throw Error("unpaired");
      const pairing = prior?.pairing ?? 0;
      const nonce = randomUUID(),
        expires = now + 60000;
      db.prepare("DELETE FROM device_challenge WHERE expires<=? OR device=?").run(now, device);
      db.prepare("INSERT INTO device_challenge VALUES(?,?,?,?,?,?,?)").run(
        nonce,
        kind,
        device,
        pairing,
        authority,
        expires,
        prior?.connection ?? null,
      );
      return {
        nonce,
        message: deviceChallenge(kind, owner, session, authority, device, pairing, nonce, expires),
      };
    });
  }
  // The owner confirms the displayed fingerprint separately from the node proof.
  function finish(nonce: string, key: string, signature: string, ownerFingerprint?: string) {
    const result = tx((now) => {
      const c = db
        .prepare("DELETE FROM device_challenge WHERE nonce=? AND authority=? RETURNING *")
        .get(nonce, authority);
      if (!c || now >= Number(c.expires)) return null;
      const device = String(c.device),
        prior = peer(device),
        pairing = Number(c.pairing);
      const kind = c.kind === "pair" ? "pair" : "connect";
      if (
        (prior?.pairing ?? 0) !== pairing ||
        (prior?.connection ?? null) !== c.previous ||
        !verifyDevice(
          key,
          deviceChallenge(
            kind,
            owner,
            session,
            authority,
            device,
            pairing,
            nonce,
            Number(c.expires),
          ),
          signature,
        )
      )
        return null;
      if (kind === "pair") {
        if (
          hash(key) !== ownerFingerprint ||
          db.prepare("SELECT 1 FROM device_call WHERE device=? AND status='unknown'").get(device)
        )
          return null;
        for (const row of db
          .prepare("SELECT goal FROM device_call WHERE device=? AND status='ready'")
          .all(device))
          stopGoal(db, String(row.goal), "repaired", now);
        db.prepare(`INSERT INTO device(id,authority,pairing,publicKey) VALUES(?,?,?,?)
 ON CONFLICT(id) DO UPDATE SET authority=excluded.authority,pairing=excluded.pairing,
 publicKey=excluded.publicKey,connection=NULL,lease=lease+1`).run(
          device,
          authority,
          pairing + 1,
          key,
        );
        return { device, pairing: pairing + 1, connection: null };
      }
      if (prior?.authority !== authority || prior.publicKey !== key) return null;
      const connection = randomUUID();
      db.prepare("UPDATE device SET connection=? WHERE id=?").run(connection, device);
      return { device, pairing, connection };
    });
    if (!result) throw Error("proof denied");
    if (result.connection) live.add(result.connection);
    return result;
  }
  function online(device: string, connection: string) {
    const d = peer(device);
    return live.has(connection) && d?.authority === authority && d.connection === connection;
  }
  function disconnect(device: string, connection: string) {
    tx((now) => {
      if (!online(device, connection)) return;
      db.prepare("UPDATE device SET connection=NULL WHERE id=?").run(device);
      db.prepare(`UPDATE goal SET state='waiting_device',changed=?,revision=revision+1 WHERE state='ready'
 AND id IN (SELECT goal FROM device_call WHERE device=? AND status='ready')`).run(now, device);
    });
    live.delete(connection);
  }
  return { challenge, finish, online, disconnect };
}
