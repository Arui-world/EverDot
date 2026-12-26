import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { openLedger } from './ledger.mjs';

export function inbox(dir) {
  const file = join(dir, 'inbox.sqlite');
  const a = new DatabaseSync(file);
  const b = new DatabaseSync(file);
  try {
    a.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE inbox(event TEXT PRIMARY KEY, owner TEXT, epoch INTEGER, until INTEGER, done INTEGER);
      INSERT INTO inbox VALUES ('event-1',NULL,0,0,0);
      INSERT OR IGNORE INTO inbox VALUES ('event-1',NULL,0,0,0);
    `);
    b.exec('PRAGMA synchronous=FULL');
    const view = db => db.prepare('SELECT epoch FROM inbox WHERE event=?').get('event-1').epoch;
    const claim = (db, owner, epoch, now) => db.prepare(`
      UPDATE inbox SET owner=?,epoch=epoch+1,until=? WHERE event='event-1'
        AND epoch=? AND until<=? AND done=0 RETURNING epoch`).get(owner, now+10, epoch, now)?.epoch ?? null;
    const finish = (db, owner, epoch, now) => db.prepare(`
      UPDATE inbox SET done=1 WHERE event='event-1' AND owner=? AND epoch=? AND until>? AND done=0
    `).run(owner, epoch, now).changes;
    // Both consumers read epoch 0 before either tries to claim.
    const initial = [view(a), view(b)];
    const race = [claim(a, 'A', initial[0], 10), claim(b, 'B', initial[1], 10)];
    const expired = finish(a, 'A', 1, 20);
    const next = claim(b, 'B', view(b), 20);
    const stale = finish(a, 'A', 1, 21);
    const valid = finish(b, 'B', next, 21);
    const duplicate = finish(b, 'B', next, 21);
    return { initial, race, expired, next, stale, valid, duplicate, rows: a.prepare('SELECT * FROM inbox').all() };
  } finally { b.close(); a.close(); }
}

export function windows(dir) {
  const ledger = openLedger(dir);
  const { control, external } = ledger;
  const args = { text: 'hello', target: 'box' };
  const approval = { name: 'record', actor: 'dot-A', task: 12, args, allow: true, until: 101 };
  const trace = [];
  const mark = point => trace.push({ point, ...ledger.stats() });
  const decide = () => ledger.decide(approval, 12, 'record', args, 100);
  try {
    control.exec('BEGIN IMMEDIATE');
    decide();
    control.exec('ROLLBACK');
    mark('decision rolled back');
    decide();
    mark('approved before execution');
    ledger.claim(12, args, 100);
    mark('claim committed');
    external.exec('BEGIN IMMEDIATE');
    ledger.write(12);
    external.exec('ROLLBACK');
    mark('external rollback');
    ledger.quarantine();
    ledger.reconcile(12, true);
    mark('no proof');
    return trace;
  } finally { ledger.close(); }
}
