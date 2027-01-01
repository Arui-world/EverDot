// V02 isolated control fixture. No business dispatch or model execution.
import { verify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

export function control(dir) {
  const db = new DatabaseSync(join(dir, "control.db"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS job(
      id TEXT PRIMARY KEY, intent TEXT, publicKey TEXT, generation INTEGER,
      valid INTEGER DEFAULT 1, claimed INTEGER DEFAULT 0, effect TEXT DEFAULT 'unknown'
    );
    CREATE TABLE IF NOT EXISTS delivery(id TEXT PRIMARY KEY);
  `);
  function register(intent, publicKey) {
    db.prepare("INSERT INTO job(id,intent,publicKey,generation) VALUES(?,?,?,?)")
      .run(intent.id, JSON.stringify(intent), publicKey, intent.generation);
  }
  function stop(id) {
    db.prepare("UPDATE job SET valid=0,generation=generation+1 WHERE id=? AND valid=1").run(id);
  }
  function redeem(intent, now) {
    if (now >= intent.deadline) {
      stop(intent.id);
      return false;
    }
    return db.prepare(`UPDATE job SET claimed=1 WHERE id=? AND intent=? AND generation=?
      AND claimed=0 AND valid=1`).run(intent.id, JSON.stringify(intent), intent.generation)
      .changes === 1;
  }
  function reconcile(id, receipt, now) {
    const job = db.prepare("SELECT * FROM job WHERE id=? AND claimed=1").get(id);
    if (!job) return;
    const intent = JSON.parse(job.intent);
    const { target, content, deadline } = intent;
    if (now >= deadline) stop(id);
    if (!receipt) return;
    let signed;
    try {
      signed = JSON.parse(receipt);
    } catch {
      return;
    }
    if (signed?.message !== JSON.stringify({ intent, result: "applied" }) ||
        typeof signed.signature !== "string" ||
        !verify(null, Buffer.from(signed.message), job.publicKey, Buffer.from(signed.signature, "base64"))) return;

    // Read the application's durable state directly, never accept a node-provided count.
    const rows = observe(dir, id);
    if (rows.length !== 1 || rows[0].target !== target || rows[0].content !== content) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE job SET effect='applied' WHERE id=?").run(id);
      db.prepare(`INSERT OR IGNORE INTO delivery SELECT id FROM job
        WHERE id=? AND valid=1 AND generation=?`).run(id, intent.generation);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  function state(id) {
    const { effect, claimed } = db.prepare("SELECT effect,claimed FROM job WHERE id=?").get(id);
    const deliveries = db.prepare("SELECT count(*) n FROM delivery WHERE id=?").get(id).n;
    return { effect, claimed, deliveries, writes: observe(dir, id).length };
  }
  return { register, stop, redeem, reconcile, state, close: () => db.close() };
}

function observe(dir, id) {
  const app = new DatabaseSync(join(dir, "app.db"), { readOnly: true });
  try {
    return app.prepare("SELECT * FROM writes WHERE id=?").all(id);
  } finally {
    app.close();
  }
}
