import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { hash, root } from "../../../packages/evidence/src/vault.js";
import { policy } from "../../../packages/core/src/approval.js";

export function requireState(condition: unknown): asserts condition {
  if (!condition) throw Error("invalid delivery generation");
}
export function file(path: string) {
  const s = lstatSync(path, { bigint: true });
  requireState(s.isFile() && s.nlink === 1n && s.ino);
  return [s.dev, s.ino, s.birthtimeNs].join("/");
}
export function identity(dir: string, session: string) {
  const path = join(dir, `${session}.lock.db`);
  const original = file(path);
  const lock = new DatabaseSync(path, { readOnly: true });
  try {
    requireState(version(lock) === 1 && file(path) === original);
  } finally {
    lock.close();
  }
  return [
    root(dir),
    file(join(dir, "control.db")),
    file(join(dir, "delivery-host.db")),
    original,
  ].join(":");
}
export function syncDirectory(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function locked(path: string) {
  file(path);
  const db = new DatabaseSync(`${pathToFileURL(path).href}?mode=rw`);
  try {
    db.exec("PRAGMA synchronous=FULL;PRAGMA busy_timeout=0;BEGIN IMMEDIATE");
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
export function empty(path: string) {
  closeSync(openSync(path, "wx", 0o600));
}
export type Location = {
  dir: string;
  files: string;
  session: string;
  authority: number;
  generation: number;
};
type Snapshot = {
  path: string;
  root: string;
  digest: string;
  files: { name: string; size: number; digest: string }[];
  schema: number;
  observed: number;
  keyVersions: string[];
};
export type Copy = {
  backup: Snapshot;
  to: string;
  root: string;
  reservation: string;
  sourceDigest: string;
  targetDigest?: string;
  next?: Location;
  mappings?: string[];
};
type RecordEntry = {
  phase: "active" | "sealing" | "sealed" | "prepared";
  active: Location;
  copy?: Copy;
  move?: { from: string; to: string; backup: string; originalPin: string };
  operation: string;
  previous: string;
  anchor: string;
  seq: number;
  at: number;
};
export function pin(anchor: string, loc: Location) {
  return hash(
    JSON.stringify([anchor, loc.dir, loc.files, loc.session, loc.authority, loc.generation]),
  );
}
export function marker(db: DatabaseSync) {
  return db.prepare("PRAGMA application_id").get()?.application_id;
}
export function version(db: DatabaseSync) {
  return Number(db.prepare("PRAGMA user_version").get()?.user_version);
}
export function separate(a: string, b: string) {
  requireState(
    isAbsolute(a) &&
      isAbsolute(b) &&
      resolve(a) === a &&
      resolve(b) === b &&
      a !== b &&
      !a.startsWith(`${b}/`) &&
      !b.startsWith(`${a}/`),
  );
}

// Only the host owns this directory. Never copy it with a data snapshot.
// An immutable receipt is synced before advancing the SQLite high-water mark.
// A torn publication (extra receipt or missing generation) quarantines the host.
export function journal(host: string, init = false) {
  root(host);
  const path = join(host, "authority.db");
  if (init) {
    requireState(!readdirSync(host).length);
    empty(path);
    syncDirectory(host);
  }
  const anchor = () => hash(`${root(host)}:${file(path)}`);
  const owner = anchor();
  const db = locked(path);
  try {
    const seq = version(db);
    requireState((init ? seq === 0 : seq > 0) && seq < 2147483647);
    const entries = () =>
      readdirSync(host).filter(
        (name) => name !== "authority.db" && name !== "authority.db-journal",
      );
    const rec = (n: number) => join(host, `${n}.json`);
    const seal = (n: number, digest: string) => join(host, `${n}-${digest}.ok`);
    requireState(entries().length === seq * 2);
    let previous = "",
      last: RecordEntry | undefined;
    const operations = new Set<string>();
    for (let i = 1; i <= seq; i++) {
      file(rec(i));
      const raw = readFileSync(rec(i), "utf8");
      const row = JSON.parse(raw) as RecordEntry;
      requireState(
        row.anchor === owner &&
          row.seq === i &&
          row.previous === previous &&
          Number.isSafeInteger(row.at) &&
          row.at <= Date.now(),
      );
      last = row;
      operations.add(row.operation);
      previous = hash(raw);
      file(seal(i, previous));
    }
    function check() {
      requireState(
        db.isTransaction &&
          owner === anchor() &&
          version(db) === seq &&
          entries().length === seq * 2,
      );
      if (seq) {
        file(rec(seq));
        file(seal(seq, previous));
        requireState(hash(readFileSync(rec(seq), "utf8")) === previous);
      }
    }
    return {
      owner,
      last,
      seq,
      check,
      used: (id: string) => operations.has(id),
      close: () => db.close(),
      publish(
        entry: Pick<RecordEntry, "phase" | "active" | "copy" | "move" | "operation">,
        at = Date.now(),
      ) {
        check();
        requireState(Number.isSafeInteger(at) && at >= (last?.at ?? 0));
        const value = { ...entry, at, seq: seq + 1, previous, anchor: owner };
        writeFileSync(rec(seq + 1), JSON.stringify(value), {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
        empty(seal(seq + 1, hash(JSON.stringify(value))));
        syncDirectory(host);
        db.exec(`PRAGMA user_version=${seq + 1};COMMIT`);
        syncDirectory(host);
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function validateStorage(db: DatabaseSync, loc: Location) {
  const r = db
    .prepare(
      "SELECT session,authority,observed,enabled FROM binding b,installation i WHERE b.id=1 AND i.id=1 AND i.mode=?",
    )
    .get(policy);
  requireState(
    version(db) === 7 &&
      marker(db) === loc.generation &&
      r?.session === loc.session &&
      Number(r.authority) >= loc.authority &&
      Number(r.observed) <= Date.now(),
  );
  return r;
}

export function validate(db: DatabaseSync, loc: Location) {
  const r = validateStorage(db, loc);
  requireState(r.enabled === 1 && r.authority === loc.authority);
}

const live = new WeakSet<(db: DatabaseSync) => boolean>();
export function activeGuard(guard: ((db: DatabaseSync) => boolean) | undefined, db: DatabaseSync) {
  return !!guard && live.has(guard) && guard(db);
}

export function acquire(host: string, dir: string, expected: string) {
  return hold(host, dir, expected, "business");
}

// A system reconciliation lease cannot authorize a Control or a worker.
export function acquireReconciliation(host: string, dir: string, expected: string) {
  return hold(host, dir, expected, "reconcile");
}

function hold(host: string, dir: string, expected: string, purpose: "business" | "reconcile") {
  separate(host, dir);
  const log = journal(host);
  try {
    const state = log.last;
    requireState(state?.phase === "active");
    const { active: loc, at } = state;
    requireState(
      loc.dir === dir &&
        expected === pin(log.owner, loc) &&
        loc.files === identity(dir, loc.session),
    );
    const lease = locked(join(dir, "delivery-host.db"));
    try {
      requireState(version(lease) === loc.generation);
      function guard(db: DatabaseSync) {
        log.check();
        requireState(
          at <= Date.now() &&
            lease.isTransaction &&
            loc.files === identity(dir, loc.session) &&
            version(lease) === loc.generation &&
            db.location() === join(dir, "control.db"),
        );
        if (purpose === "business") validate(db, loc);
        else validateStorage(db, loc);
        return true;
      }
      const current = (db: DatabaseSync) => {
        try {
          return guard(db);
        } catch {
          return false;
        }
      };
      if (purpose === "business") live.add(current);
      return {
        current,
        close() {
          live.delete(current);
          lease.close();
          log.close();
        },
      };
    } catch (error) {
      lease.close();
      throw error;
    }
  } catch (error) {
    log.close();
    throw error;
  }
}
