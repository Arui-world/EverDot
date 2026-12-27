import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { lstatSync } from "node:fs";
import { type Keys, vault } from "../../../packages/evidence/src/vault.js";
import { ledger } from "../../../packages/worker/src/ledger.js";
import { checkKeyRing, transaction } from "./control.js";

// Offline start when business credentials have been withdrawn. No user token,
// API, migrations, Session storage, or job consumer is available in this mode.
export function reconcileExisting(dir: string, keys: Keys) {
  const objects = vault(dir, keys);
  const path = join(dir, "control.db");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw Error("untrusted control");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL");
    if (db.prepare("PRAGMA user_version").get()?.user_version !== 6) throw Error("incompatible");
    checkKeyRing(db, objects.identifiers, false);
    const session = db.prepare("SELECT session FROM binding WHERE id=1").get()?.session;
    if (typeof session !== "string") throw Error("missing binding");
    if (!ledger(db, (fn) => transaction(db, fn), session, objects).reconcile(true))
      throw Error("old host active");
  } finally {
    db.close();
  }
}
