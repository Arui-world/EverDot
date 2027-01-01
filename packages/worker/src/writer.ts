import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { belongsTo } from "./inbox.js";
import type { Claim, Consumer, Store } from "./inbox.js";

// Strong references keep a failed close quarantined until the owning process exits.
const held = new Set<DatabaseSync>();

function isolate(db: DatabaseSync, session: string) {
  const file = db.location();
  if (!file || !/^[-a-f0-9]{36}$/.test(session)) throw Error("invalid claim");
  const base = join(dirname(file), session);
  // Managed delivery instances provision the lock once. Other profiles
  // retain their existing lazy initialization.
  const managed = db.prepare("PRAGMA application_id").get()?.application_id !== 0;
  const path = `${base}.lock.db`;
  const lock = new DatabaseSync(managed ? `${pathToFileURL(path).href}?mode=rw` : path);
  try {
    if (managed && lock.prepare("PRAGMA user_version").get()?.user_version !== 1)
      throw Error("invalid session lock");
    lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  } catch (e) {
    lock.close();
    if ((e as { errcode?: number }).errcode === 5) return null;
    throw e;
  }
  return { lock, base };
}

export async function withSessionLock<T>(db: DatabaseSync, session: string, run: () => Promise<T>) {
  const host = isolate(db, session);
  if (!host) return null;
  try {
    return await run();
  } finally {
    host.lock.close();
  }
}

// Only the host mutex. No SDK storage, session handle or writer generation.
export function isolatedCheck(db: DatabaseSync, session: string, check: () => void) {
  const host = isolate(db, session);
  if (!host) return false;
  try {
    check();
    return true;
  } finally {
    host.lock.close();
  }
}
export async function isolateBrowserStartup(store: Store) {
  const scope = store.browser;
  if (!scope) return true;
  const host = isolate(store.db, store.session);
  if (!host) return false;
  try {
    if (!scope.current()) throw Error("wrong browser instance");
    const { isolatePrevious } = await import("../../computer/src/docker.js");
    await isolatePrevious(scope.instance);
    return scope.current();
  } finally {
    host.lock.close();
  }
}
export function acquireWriter(store: Store, worker: Consumer, job: Claim) {
  const { db, session, write } = store;
  if (!belongsTo(worker, store) || !worker.current(job) || !store.authorized())
    throw Error("invalid claim");
  const host = isolate(db, session);
  if (!host) return null;
  const { lock, base } = host;
  try {
    const generation = write(() => {
      if (!worker.current(job) || !store.authorized()) throw Error("invalid claim");
      const next = db
        .prepare(`INSERT INTO writer VALUES(?,1,?)
      ON CONFLICT(session) DO UPDATE SET generation=generation+1,run=excluded.run
      RETURNING generation`)
        .get(session, job.run);
      if (!next) throw Error("writer unavailable");
      store.approvals?.audit(job.id, job.run, "worker", `writer_acquired:${next.generation}`);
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
