import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { fixture } from "./fixture.mjs";
import { openControl } from "../../dist/apps/server/src/control.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { acquireWriter } from "../../dist/packages/worker/src/writer.js";
export const token = () => randomBytes(32).toString("hex");
export const keys = () => ({
  active: "v1",
  versions: { v1: { ledger: token(), object: token() } },
});
export function local(t) {
  const { config, connections } = fixture(t);
  config.keys = keys();
  function connect() {
    const s = openControl(config);
    connections.add(s.db);
    return s;
  }
  const store = connect();
  return { config, connections, connect, store };
}
export function proposal(t, text = "合成\r\n text 🟠") {
  let cleanup;
  t.after(() => cleanup?.());
  const scope = local(t);
  const { store, config } = scope;
  const { db, approvals: book } = store;
  const event = store.accept({ key: "test", text: "synthetic" }).id;
  const w = consumer(store),
    job = w.claim(),
    writer = acquireWriter(store, w, job);
  cleanup = () => {
    try {
      writer.release();
    } catch {}
  };
  db.prepare("UPDATE event SET submission=8 WHERE id=?").run(event);
  const source = { event, submission: 8, task: 12, assistant: 10, call: "1", text };
  const card = book.propose(job, source, writer.check);
  const decide = (action = "approve", key = "key", rev = 1, id = card.id) =>
    store.write(() => book.decision(id, { key, revision: rev, digest: card.digest, action }));
  const invoke = (c = source, barrier) => book.invoke(job, c, writer.check, barrier);
  const artifact = join(config.dir, `artifact-${card.target}.enc`);
  return { ...scope, db, book, job, writer, source, card, decide, invoke, artifact };
}
