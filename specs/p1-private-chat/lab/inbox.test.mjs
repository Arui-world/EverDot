// P1-T01 / AC03.1. Isolated SQL experiment, no Session lock or runtime.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'everdot-inbox-'));
  const connections = [];
  t.after(() => {
    try {
      for (const db of connections) db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  function connect(owner) {
    const db = new DatabaseSync(join(dir, 'control.db'));
    connections.push(db);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    return { db, owner };
  }
  const A = connect('A');
  A.db.exec(`
    CREATE TABLE inbox (
      id TEXT PRIMARY KEY, owner TEXT, epoch INTEGER DEFAULT 0, expires INTEGER DEFAULT 0
    ) STRICT;
    CREATE TABLE event (
      box TEXT REFERENCES inbox(id), seq INTEGER, owner TEXT, epoch INTEGER,
      state TEXT DEFAULT 'pending', PRIMARY KEY (box, seq)
    ) STRICT;
    INSERT INTO inbox(id) VALUES ('main'), ('other');
    INSERT INTO event(box, seq) VALUES ('main',1), ('main',2), ('other',1);
  `);
  return { A, B: connect('B') };
}

function snapshot({ db }, box = 'main') {
  return db.prepare('SELECT owner,epoch,expires FROM inbox WHERE id=?').get(box);
}

function events({ db }, box = 'main') {
  return db.prepare('SELECT seq,state,owner,epoch FROM event WHERE box=? ORDER BY seq')
    .all(box).map(row => [row.seq, row.state, row.owner, row.epoch]);
}

test('AC03.1 negative control: per-event updates admit two active consumers', t => {
  const { A, B } = fixture(t);
  const take = ({ db, owner }, seq) => db.prepare(`
    UPDATE event SET state='claimed', owner=?
    WHERE box='main' AND seq=? AND state='pending'
  `).run(owner, seq).changes;
  assert.equal(take(A, 1), 1);
  assert.equal(take(B, 2), 1);
  const rows = events(B);
  assert.deepEqual(rows, [[1, 'claimed', 'A', null], [2, 'claimed', 'B', null]]);
  t.diagnostic(JSON.stringify({ unsafe: rows }));
});

// The clock is logical. The consumer pauses only AFTER commit so no database
// write lock can mask another consumer's attempt on the same or a different box.
function claim({ db, owner }, box, seq, seen, now) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const acquired = db.prepare(`
      UPDATE inbox SET owner=?, epoch=epoch+1, expires=?
      WHERE id=? AND epoch=? AND expires<=?
    `).run(owner, now + 10, box, seen, now).changes;
    if (!acquired) {
      db.exec('ROLLBACK');
      return 'busy';
    }
    const changed = db.prepare(`
      UPDATE event SET state='claimed', owner=?, epoch=?
      WHERE box=? AND seq=? AND seq=(
        SELECT MIN(seq) FROM event WHERE box=? AND state!='done'
      )
    `).run(owner, seen + 1, box, seq, box).changes;
    db.exec(changed ? 'COMMIT' : 'ROLLBACK');
    return changed ? 'claimed' : 'not-head';
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function renew({ db, owner }, epoch, now) {
  return db.prepare(`
    UPDATE inbox SET expires=? WHERE id='main' AND owner=? AND epoch=? AND expires>?
  `).run(now + 10, owner, epoch, now).changes;
}

function complete({ db, owner }, box, seq, epoch, now) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const changed = db.prepare(`
      UPDATE event SET state='done'
      WHERE box=? AND seq=? AND state='claimed' AND owner=? AND epoch=?
        AND EXISTS (SELECT 1 FROM inbox WHERE id=? AND owner=? AND epoch=? AND expires>?)
    `).run(box, seq, owner, epoch, box, owner, epoch, now).changes;
    if (changed) {
      const released = db.prepare(`
        UPDATE inbox SET owner=NULL, expires=0 WHERE id=? AND owner=? AND epoch=? AND expires>?
      `).run(box, owner, epoch, now).changes;
      assert.equal(released, 1);
    }
    db.exec('COMMIT');
    return changed;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

for (const [first, next] of [['A', 'B'], ['B', 'A']]) {
  test(`AC03.1 ${first} wins, ${next} cannot skip E1, takeover fences old consumer`, t => {
    const workers = fixture(t);
    const x = workers[first], y = workers[next];
    const initial = [snapshot(x).epoch, snapshot(y).epoch];
    assert.deepEqual(initial, [0, 0]);
    function step(time, action, result, expected, box = 'main') {
      const lease = snapshot(x, box);
      const rows = events(y, box);
      t.diagnostic(JSON.stringify({ time, action, result, box, lease, rows }));
      assert.equal(result, expected);
      const active = rows.filter(row => row[1] === 'claimed');
      assert.ok(active.length <= 1);
      if (active.length) assert.deepEqual(active[0].slice(2), [lease.owner, lease.epoch]);
    }
    step(10, 'win E1', claim(x, 'main', 1, initial[0], 10), 'claimed');
    step(10, 'stale read E2', claim(y, 'main', 2, initial[1], 10), 'busy');
    step(11, 'fresh read E2', claim(y, 'main', 2, snapshot(y).epoch, 11), 'busy');
    assert.deepEqual(events(y), [[1, 'claimed', first, 1], [2, 'pending', null, null]]);
    step(11, 'other box', claim(y, 'other', 1, 0, 11), 'claimed', 'other');
    step(12, 'other done', complete(y, 'other', 1, 1, 12), 1, 'other');
    assert.deepEqual(events(x, 'other'), [[1, 'done', next, 1]]);
    step(12, 'renew', renew(x, 1, 12), 1);
    step(20, 'renewal still valid', claim(y, 'main', 2, 1, 20), 'busy');
    step(22, 'expired renew', renew(x, 1, 22), 0);
    step(22, 'expired complete', complete(x, 'main', 1, 1, 22), 0);
    step(22, 'obsolete CAS', claim(y, 'main', 1, initial[1], 22), 'busy');
    step(22, 'skip E1', claim(y, 'main', 2, 1, 22), 'not-head');
    assert.equal(snapshot(y).epoch, 1);
    step(22, 'recover E1', claim(y, 'main', 1, 1, 22), 'claimed');
    step(23, 'late renew', renew(x, 1, 23), 0);
    step(23, 'late complete', complete(x, 'main', 1, 1, 23), 0);
    step(23, 'complete E1', complete(y, 'main', 1, 2, 23), 1);
    step(24, 'take E2', claim(y, 'main', 2, 2, 24), 'claimed');
    step(24, 'same owner stale epoch', renew(y, 2, 24), 0);
    step(24, 'same owner stale complete', complete(y, 'main', 2, 2, 24), 0);
    step(24, 'complete E2', complete(y, 'main', 2, 3, 24), 1);
    step(25, 'duplicate complete', complete(y, 'main', 2, 3, 25), 0);
    assert.deepEqual(events(x), [[1, 'done', next, 2], [2, 'done', next, 3]]);
    assert.equal(snapshot(x).owner, null);
  });
}
