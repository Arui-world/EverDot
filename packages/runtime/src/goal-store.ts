import type { Claim, Store } from "../../worker/src/inbox.js";
import { existsSync, lstatSync, closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";

export type Mapping = {
  phase: string;
  fileId: string | null;
  root: number | null;
  marker: string;
};

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) throw Error("unsafe session");
  return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
}

// The caller holds the binding-wide host lock. Only allocation may create a file.
// A ready mapping must never be repaired by Harness.root's create-if-absent path.
export async function openGoalStorage(
  path: string,
  m: Mapping,
  register: (id: string) => void,
  barrier?: (point: string) => void,
) {
  if (
    !["allocated", "initializing", "ready", "submitting", "mapped"].includes(m.phase) ||
    (m.phase === "allocated" && (m.fileId !== null || m.root !== null)) ||
    (m.phase === "initializing" && m.root !== null)
  )
    throw Error("invalid mapping");
  let expected = m.fileId;
  if (m.phase === "allocated" && expected === null && m.root === null) {
    for (const suffix of ["-wal", "-shm", "-journal"])
      if (existsSync(path + suffix)) throw Error("orphan session");
    if (!existsSync(path)) closeSync(openSync(path, "wx", 0o600));
    barrier?.("empty");
    if (lstatSync(path).size !== 0) throw Error("unexpected database");
    expected = identity(path);
    register(expected);
  }
  if (expected !== identity(path)) throw Error("replaced session");
  for (const suffix of ["-wal", "-shm", "-journal"])
    if (existsSync(path + suffix)) identity(path + suffix);
  const initial = m.phase === "allocated" || m.phase === "initializing";
  if (!initial && (!m.root || !lstatSync(path).size)) throw Error("missing root");
  const db = new DatabaseSync(`${pathToFileURL(path).href}?mode=rw`);
  let storage: SqliteStorage | undefined;
  try {
    if (identity(path) !== expected || db.location() !== path) throw Error("wrong session");
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    storage = await SqliteStorage.open(new NodeSqliteDatabase(db));
    const roots = (await storage.scanConversations({}, 2, undefined, ctx)).items;
    const root = roots[0];
    if (roots.length > 1 || (!initial && root?.id !== m.root)) throw Error("root mismatch");
    if (root) {
      const first = await storage.scanEntries(
        { conversationId: root.id, order: "ascending" },
        10,
        undefined,
        ctx,
      );
      const marks = first.items.filter((e) => e.kind === "everdot.binding");
      if (marks.length !== 1 || marks[0]?.data !== m.marker) throw Error("marker mismatch");
    }
    if (initial || m.phase === "ready") {
      if (
        (await storage.scanSubmissions({}, 1, undefined, ctx)).items.length ||
        (await storage.scanTasks({}, 1, undefined, ctx)).items.length
      )
        throw Error("unexpected history");
    }
    return storage;
  } catch (e) {
    if (storage) await storage.close(ctx);
    else if (db.isOpen) db.close();
    throw e;
  }
}
export function stepPath(base: string, event: string) {
  if (!/^[0-9a-f-]{36}$/.test(event)) throw Error("invalid event id");
  return `${base}.${event}`;
}
export function validateMarker(
  m: Mapping,
  session: string,
  event: string,
  goal: string,
  ordinal: number,
) {
  const parts = JSON.parse(m.marker);
  if (
    !Array.isArray(parts) ||
    parts.length !== 6 ||
    parts[0] !== session ||
    parts[1] !== event ||
    parts[2] !== goal ||
    parts[3] !== 1 ||
    parts[4] !== ordinal ||
    typeof parts[5] !== "string"
  )
    throw Error("wrong root binding");
}
// Verify the last checkpoint before opening the next. At completion reopen
// every original answer, one file at a time under the same host lock.
export async function verifyHistory(store: Store, job: Claim, base: string, check: () => void) {
  const p = job.goal;
  if (!p || p.ordinal === 1) return;
  const rows = store.db
    .prepare(`SELECT s.*,e.submission,e.task FROM goal_step s JOIN event e ON s.event=e.id
 WHERE s.goal=? AND s.ordinal BETWEEN ? AND ? ORDER BY s.ordinal`)
    .all(p.id, p.ordinal === p.spec.count ? 1 : p.ordinal - 1, p.ordinal - 1);
  for (const row of rows) {
    check();
    const event = String(row.event),
      m = row as Mapping;
    if (m.phase !== "mapped") throw Error("unsettled history");
    validateMarker(m, store.session, event, p.id, Number(row.ordinal));
    const storage = await openGoalStorage(stepPath(base, event), m, () => {
      throw Error("not allocated");
    });
    try {
      const root = (await storage.scanConversations({}, 1, undefined, ctx)).items[0];
      if (!root) throw Error("missing root");
      const saved = await storage.submissionByRequest(root.id, event, ctx);
      if (
        !saved ||
        saved.status !== "done" ||
        saved.type !== "input" ||
        saved.id !== row.submission ||
        saved.answer !== row.answer
      )
        throw Error("lost answer");
      const entry = (await storage.entry(root.id, saved.answer, ctx))?.entry;
      const content = entry?.model?.[0];
      if (
        entry?.byTaskId !== row.task ||
        content?.role !== "assistant" ||
        content.content.length !== 1 ||
        content.content[0]?.type !== "text" ||
        content.content[0].text !== row.record
      )
        throw Error("wrong answer");
    } finally {
      await storage.close(ctx);
    }
  }
}
