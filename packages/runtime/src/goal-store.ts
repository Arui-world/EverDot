import type { Claim, Store } from "../../worker/src/inbox.js";
import { singleCall, toolName, type Intent } from "../../core/src/approval.js";
import { existsSync, lstatSync, closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  applySqliteMigrations,
  CURRENT_SQLITE_SCHEMA_VERSION,
  SqliteStorage,
} from "@earendil-works/pi-durable/storage/sqlite";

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

function schema(db: DatabaseSync) {
  return JSON.stringify(
    db.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name").all(),
  );
}

// Compare against a pristine database from the installed SDK. Opening storage
// on the candidate first would migrate it before we knew what it contained.
async function pristineSchema() {
  const db = new DatabaseSync(":memory:");
  try {
    await applySqliteMigrations(new NodeSqliteDatabase(db));
    return schema(db);
  } finally {
    db.close();
  }
}
let expectedSchema: Promise<string> | undefined;
async function checkSchema(db: DatabaseSync, initial: boolean) {
  const actual = schema(db);
  if (initial && actual === "[]") return;
  expectedSchema ??= pristineSchema();
  if (
    actual !== (await expectedSchema) ||
    db.prepare("SELECT version FROM durable_schema WHERE singleton=1").get()?.version !==
      CURRENT_SQLITE_SCHEMA_VERSION
  )
    throw Error("incompatible session");
  if (initial && !db.prepare("SELECT 1 FROM conversations LIMIT 1").get()) {
    if (
      !db
        .prepare("SELECT 1 FROM durable_metadata WHERE singleton=1 AND next_id='2' AND next_seq=1")
        .get()
    )
      throw Error("unexpected metadata");
    for (const table of [
      "record_ids",
      "entries",
      "tasks",
      "submissions",
      "documents",
      "document_revisions",
    ])
      if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) throw Error("unexpected history");
  }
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
    barrier?.("registered");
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
    await checkSchema(db, initial);
    if (identity(path) !== expected) throw Error("replaced session");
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
// Synchronous, read-only projection of Pi Durable 1.11's SQLite records.
// SqliteStorage.open always runs migrations, even on an existing session.
// Never create a file or run a writable Harness to serve a read or delivery.
export function verifyOriginal(base: string, session: string, row: Record<string, unknown>) {
  inspectOriginal(base, session, row, false);
}

// Offline only. The host has closed all writers and ruled out WALs and journals.
export async function verifySealedStep(
  base: string,
  session: string,
  row: Record<string, unknown>,
  pending?: Intent & { text: string },
) {
  const path = stepPath(base, String(row.event));
  // Read-only evidence checks may leave an empty WAL and its shared index.
  const wal = `${path}-wal`,
    shm = `${path}-shm`;
  if (existsSync(`${path}-journal`) || existsSync(wal) !== existsSync(shm))
    throw Error("unsealed step");
  if (existsSync(wal)) {
    identity(wal);
    identity(shm);
    if (lstatSync(wal).size !== 0) throw Error("uncheckpointed step");
  }
  const db = new DatabaseSync(`${pathToFileURL(path).href}?immutable=1`, { readOnly: true });
  try {
    await checkSchema(db, false);
    if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok")
      throw Error("invalid step");
  } finally {
    db.close();
  }
  inspectOriginal(base, session, row, true, pending);
}

function inspectOriginal(
  base: string,
  session: string,
  row: Record<string, unknown>,
  sealed: boolean,
  pending?: Intent & { text: string },
) {
  const event = String(row.event),
    path = stepPath(base, event);
  const m = row as Mapping;
  if (m.phase !== "mapped" || !m.root || !m.fileId || identity(path) !== m.fileId)
    throw Error("lost session");
  validateMarker(m, session, event, String(row.goal), Number(row.ordinal));
  for (const suffix of ["-wal", "-shm", "-journal"])
    if (existsSync(path + suffix)) identity(path + suffix);
  const db = new DatabaseSync(sealed ? `${pathToFileURL(path).href}?immutable=1` : path, {
    readOnly: true,
  });
  try {
    if (db.location() !== path || identity(path) !== m.fileId) throw Error("wrong session");
    db.exec("BEGIN");
    if (
      db.prepare("SELECT version FROM durable_schema WHERE singleton=1").get()?.version !==
      CURRENT_SQLITE_SCHEMA_VERSION
    )
      throw Error("unknown session version");
    const roots = db.prepare("SELECT id,record FROM conversations LIMIT 2").all();
    if (
      roots.length !== 1 ||
      roots[0]?.id !== m.root ||
      JSON.parse(String(roots[0].record)).id !== m.root
    )
      throw Error("wrong root");
    const marks = db
      .prepare(
        "SELECT record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='everdot.binding' LIMIT 2",
      )
      .all(m.root);
    if (marks.length !== 1 || JSON.parse(String(marks[0]?.record)).data !== m.marker)
      throw Error("wrong binding");
    const submissions = db
      .prepare("SELECT id,conversation_id,request_id,status,record FROM submissions LIMIT 2")
      .all();
    const sub = submissions[0];
    if (
      submissions.length !== 1 ||
      !sub ||
      sub.id !== row.submission ||
      sub.request_id !== event ||
      sub.conversation_id !== m.root ||
      sub.status !== (pending ? "placed" : "done")
    )
      throw Error("wrong submission");
    const saved = JSON.parse(String(sub.record));
    if (
      saved.id !== row.submission ||
      saved.conversationId !== m.root ||
      saved.requestId !== event ||
      saved.type !== "input" ||
      saved.status !== sub.status ||
      (pending ? saved.answer !== undefined || row.answer !== null : saved.answer !== row.answer)
    )
      throw Error("lost answer");
    const root = m.root;
    const lookup = db.prepare("SELECT record FROM entries WHERE conversation_id=? AND id=?");
    function entry(id: number) {
      const record = JSON.parse(String(lookup.get(root, id)?.record));
      if (record.id !== id || record.conversationId !== root || record.model?.length !== 1)
        throw Error("invalid entry");
      return record;
    }
    const input = entry(saved.entry).model[0];
    if (pending) {
      const tasks = db
        .prepare("SELECT id,conversation_id,status,record FROM tasks WHERE kind='pi.tool'")
        .all();
      const t = tasks[0];
      if (
        input.role !== "user" ||
        input.content !== row.input ||
        pending.submission !== sub.id ||
        pending.event !== event ||
        tasks.length !== 1 ||
        !t ||
        t.id !== pending.task ||
        t.status !== "sleeping" ||
        t.conversation_id !== root
      )
        throw Error("wrong pending task");
      const task = JSON.parse(String(t.record));
      const signal = task.state?.signals;
      const answer = entry(pending.assistant);
      const msg = answer.model[0];
      const call = msg.content?.[0];
      if (
        task.id !== t.id ||
        task.conversationId !== root ||
        task.kind !== "pi.tool" ||
        task.abortRequested ||
        task.state?.status !== "sleeping" ||
        signal?.length !== 1 ||
        signal[0].signal !== "everdot.decision" ||
        signal[0].key !== pending.id ||
        task.input?.kind !== "model" ||
        task.input.unoffered ||
        task.input.assistant !== pending.assistant ||
        task.input.callId !== pending.call ||
        answer.byTaskId !== task.owner ||
        msg.role !== "assistant" ||
        msg.stopReason !== "toolUse" ||
        call?.type !== "toolCall" ||
        singleCall(msg.content, pending.call, { text: pending.text }, toolName) !== pending.text
      )
        throw Error("wrong pending binding");
      return;
    }
    const answer = entry(saved.answer);
    const message = answer.model[0];
    const content = message.content;
    if (
      input.role !== "user" ||
      input.content !== row.input ||
      answer.byTaskId !== row.task ||
      message.role !== "assistant" ||
      content?.length !== 1 ||
      content[0]?.type !== "text" ||
      content[0].text !== row.record ||
      !db
        .prepare(
          "SELECT 1 FROM tasks WHERE id=? AND conversation_id=? AND kind='pi.generation' AND status='terminal'",
        )
        .get(Number(row.task), m.root) ||
      identity(path) !== m.fileId
    )
      throw Error("wrong answer");
    if (Array.isArray(row.browserCalls)) {
      const tools = db
        .prepare(
          "SELECT id,record,status,conversation_id FROM tasks WHERE kind='pi.tool' ORDER BY id",
        )
        .all();
      if (tools.length !== row.browserCalls.length) throw Error("wrong tool count");
      const results = db
        .prepare(
          "SELECT id FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.tool-result' ORDER BY id",
        )
        .all(root);
      if (results.length !== tools.length) throw Error("wrong result count");
      let prior = saved.entry;
      for (const [index, tool] of tools.entries()) {
        const expected = row.browserCalls[index],
          data = JSON.parse(String(tool.record)),
          call = data.input;
        if (
          tool.id !== expected.task ||
          data.id !== tool.id ||
          tool.status !== "terminal" ||
          tool.conversation_id !== root ||
          call.kind !== "model" ||
          call.unoffered ||
          call.callId !== expected.id ||
          call.assistant <= prior ||
          call.assistant >= saved.answer ||
          (expected.assistant && expected.assistant !== call.assistant)
        )
          throw Error("wrong tool");
        const response = entry(call.assistant).model[0];
        const block = response.content[0];
        if (
          response.role !== "assistant" ||
          response.stopReason !== "toolUse" ||
          response.content.length !== 1 ||
          block.type !== "toolCall" ||
          block.name !== "activity" ||
          block.id !== expected.id ||
          block.argumentsError !== undefined ||
          JSON.stringify(block.arguments) !== JSON.stringify({ text: expected.text })
        )
          throw Error("wrong tool source");
        const outcome = data.state?.outcome;
        const resultId = outcome?.result?.entryId;
        if (
          data.conversationId !== root ||
          data.kind !== "pi.tool" ||
          data.state?.status !== "terminal" ||
          outcome?.status !== "completed" ||
          outcome.result?.kind !== "model" ||
          resultId !== results[index]?.id ||
          resultId <= call.assistant ||
          resultId >= saved.answer
        )
          throw Error("wrong tool outcome");
        const result = entry(resultId);
        const message = result.model[0];
        if (
          result.byTaskId !== tool.id ||
          message.role !== "toolResult" ||
          message.toolCallId !== expected.id ||
          message.toolName !== "activity" ||
          message.isError !== false ||
          message.content?.length !== 1 ||
          message.content[0].type !== "text" ||
          message.content[0].text !== "confirmed"
        )
          throw Error("wrong tool result");
        prior = resultId;
      }
    }
  } finally {
    db.close();
  }
}

export function verifyHistory(store: Store, job: Claim, check: () => void) {
  const p = job.goal;
  if (!p || p.ordinal === 1) return;
  const rows = store.db
    .prepare(`SELECT s.*,e.input,e.submission,e.task FROM goal_step s JOIN event e ON s.event=e.id
 WHERE s.goal=? AND s.ordinal BETWEEN ? AND ? ORDER BY s.ordinal`)
    .all(p.id, p.ordinal === p.spec.count ? 1 : p.ordinal - 1, p.ordinal - 1);
  for (const row of rows) {
    check();
    store.verifyOriginal(row);
  }
}
