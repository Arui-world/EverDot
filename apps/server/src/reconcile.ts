import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { lstatSync, readdirSync } from "node:fs";
import { acquireReconciliation, marker } from "./generation.js";
import { type Keys, vault } from "../../../packages/evidence/src/vault.js";
import { ledger } from "../../../packages/worker/src/ledger.js";
import { checkKeyRing, transaction } from "./control.js";

// Offline start when business credentials have been withdrawn. No user token,
// API, migrations, Session storage, or job consumer is available in this mode.
export function reconcileExisting(dir: string, keys: Keys, host?: string, pin?: string) {
  const guarded = readdirSync(dir).includes("delivery-host.db") || !!host || !!pin;
  const lease = guarded ? acquireReconciliation(host ?? "", dir, pin ?? "") : undefined;
  try {
    return reconcile(dir, keys, lease);
  } finally {
    lease?.close();
  }
}
function reconcile(dir: string, keys: Keys, lease?: ReturnType<typeof acquireReconciliation>) {
  const objects = vault(dir, keys);
  const path = join(dir, "control.db");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw Error("untrusted control");
  const db = new DatabaseSync(`${pathToFileURL(path).href}?mode=rw`);
  try {
    function check() {
      if (lease ? !lease.current(db) : marker(db) !== 0) throw Error("inactive generation");
    }
    check();
    db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL");
    if (![6, 7].includes(Number(db.prepare("PRAGMA user_version").get()?.user_version)))
      throw Error("incompatible");
    checkKeyRing(db, objects.identifiers, false);
    const session = db.prepare("SELECT session FROM binding WHERE id=1").get()?.session;
    if (typeof session !== "string") throw Error("missing binding");
    if (
      !ledger(
        db,
        (fn) =>
          transaction(db, () => {
            check();
            return fn();
          }),
        session,
        objects,
      ).reconcile(true)
    )
      throw Error("old host active");
  } finally {
    db.close();
  }
}
