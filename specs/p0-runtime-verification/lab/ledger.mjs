import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export function openLedger(dir) {
  const control = new DatabaseSync(join(dir, 'control.sqlite'));
  const external = new DatabaseSync(join(dir, 'external.sqlite'));
  control.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS intent(task INTEGER PRIMARY KEY, approval TEXT, state TEXT, receipt TEXT);
    CREATE TABLE IF NOT EXISTS attempt(kind TEXT);
  `);
  external.exec('CREATE TABLE IF NOT EXISTS effect(task INTEGER, receipt TEXT)');
  const read = task => control.prepare('SELECT * FROM intent WHERE task=?').get(task);
  const count = kind => control.prepare('INSERT INTO attempt VALUES (?)').run(kind);
  const stats = () => ({
    ...Object.fromEntries(['model','gate','execute','invoke'].map(kind =>
      [kind, control.prepare('SELECT count(*) AS n FROM attempt WHERE kind=?').get(kind).n])),
    effects: external.prepare('SELECT count(*) AS n FROM effect').get().n,
    intents: control.prepare('SELECT task,state,receipt FROM intent').all(),
  });

  // One synthetic Dot, session and target. Compare the entire payload, including extra fields.
  function check(approval, task, name, args, now) {
    if (!approval.allow) return 'denied';
    if (approval.until <= now) return 'expired';
    if (approval.actor !== 'dot-A') return 'actor';
    if (approval.task !== task || approval.name !== name) return 'scope';
    if (!isDeepStrictEqual(approval.args, { ...args })) return 'args';
    return 'approved';
  }

  function decide(approval, task, name, args, now) {
    const state = check(approval, task, name, args, now);
    control.prepare('INSERT INTO intent VALUES (?,?,?,NULL) ON CONFLICT(task) DO NOTHING')
      .run(task, JSON.stringify(approval), state);
    const row = read(task);
    if (row.approval !== JSON.stringify(approval)) return 'mismatch';
    return state === 'approved' ? row.state : state;
  }

  function claim(task, args, now) {
    const row = read(task);
    if (row?.state !== 'approved') return 'not-approved';
    const reason = check(JSON.parse(row.approval), task, 'record', args, now);
    if (reason !== 'approved') {
      control.prepare("UPDATE intent SET state=? WHERE task=? AND state='approved'").run(reason, task);
      return reason;
    }
    const changed = control.prepare("UPDATE intent SET state='inflight' WHERE task=? AND state='approved' AND approval=?")
      .run(task, row.approval).changes;
    return changed === 1 ? 'claimed' : 'consumed';
  }

  function write(task) {
    count('invoke');
    const receipt = 'ack-' + task;
    // Deliberately no uniqueness constraint. A second write must remain observable.
    external.prepare('INSERT INTO effect VALUES (?,?)').run(task, receipt);
    return receipt;
  }

  function acknowledge(task, receipt) {
    return control.prepare("UPDATE intent SET state='confirmed', receipt=? WHERE task=? AND state IN ('inflight','unknown')")
      .run(receipt, task).changes;
  }

  function quarantine() {
    control.exec("UPDATE intent SET state='unknown' WHERE state='inflight'");
  }

  function reconcile(task, available) {
    const rows = available ? external.prepare('SELECT receipt FROM effect WHERE task=?').all(task) : [];
    if (rows.length === 1) acknowledge(task, rows[0].receipt);
    return read(task).state;
  }
  return { control, external, count, stats, decide, claim, write, acknowledge, quarantine, reconcile,
    close() { external.close(); control.close(); } };
}
