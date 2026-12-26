import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { belongsTo } from "./inbox.js";
import type { Claim, Consumer, Store } from "./inbox.js";

// Strong references keep a failed close quarantined until the owning process exits.
const held = new Set<DatabaseSync>();

export function acquireWriter(store: Store, worker: Consumer, job: Claim) {
  const { db, session, write } = store;
  const file = db.location();
  if (!file || !belongsTo(worker, store) || !worker.current(job) || !store.authorized())
    throw Error("invalid claim");
  const base = join(dirname(file), session);
  const lock = new DatabaseSync(`${base}.lock.db`);
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  } catch (e) {
    lock.close();
    if ((e as { errcode?: number }).errcode === 5) return null;
    throw e;
  }
  try {
    const generation = write(() => {
      if (!worker.current(job) || !store.authorized()) throw Error("invalid claim");
      const next = db
        .prepare(`INSERT INTO writer VALUES(?,1,?)
      ON CONFLICT(session) DO UPDATE SET generation=generation+1,run=excluded.run
      RETURNING generation`)
        .get(session, job.run);
      if (!next) throw Error("writer unavailable");
      return next.generation as number;
    });
    held.add(lock);
    function check() {
      if (
        !held.has(lock) ||
        !lock.isTransaction ||
        !worker.current(job) ||
        !store.authorized() ||
        !db
          .prepare("SELECT 1 FROM writer WHERE session=? AND generation=? AND run=?")
          .get(session, generation, job.run)
      )
        throw Error("writer lost");
    }
    return {
      check,
      path: `${base}.sqlite`,
      generation,
      release() {
        lock.close();
        held.delete(lock);
      },
    };
  } catch (err) {
    lock.close();
    throw err;
  }
}
