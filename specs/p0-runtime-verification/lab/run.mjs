import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, release } from 'node:os';
import { createHash } from 'node:crypto';
import { inbox, windows } from './control.mjs';

const cases = {
  '01': ['contract'],
  '02': ['normal'],
  '03': ['dedup'],
  '04': ['inbox','writers','exclusive'],
  '05': ['before','request','response','intent'],
  '06': ['approved'],
  '07': ['denied','expired','actor','args','rewrite','duplicate','expire-on-resume'],
  '08': ['known'],
  '09': ['lost','unavailable','prewrite'],
  '10': ['windows','receipt'],
};

async function contract() {
  const lock = readFileSync(new URL('package-lock.json', import.meta.url), 'utf8').replaceAll('\r\n','\n');
  const { packages } = JSON.parse(lock);
  const sources = {};
  const installs = [];
  for (const [path, pkg] of Object.entries(packages)) {
    if (!path) continue;
    assert.equal(new URL(pkg.resolved).origin, 'https://registry.npmjs.org');
    assert.match(pkg.integrity, /^sha512-/);
    assert.ok(pkg.license?.trim(), 'missing license: ' + path);
    const manifest = JSON.parse(readFileSync(new URL(path + '/package.json', import.meta.url)));
    assert.equal(manifest.version, pkg.version);
    for (const key of ['preinstall','install','postinstall']) {
      if (manifest.scripts?.[key]) installs.push([path, key, manifest.scripts[key]]);
    }
    if (path.startsWith('node_modules/@earendil-works/')) {
      assert.equal(manifest.license, 'MIT');
      sources[manifest.name] = manifest.version;
    }
  }
  const sha256 = createHash('sha256').update(lock).digest('hex');
  assert.equal(sha256, '97cabf4fc75a59394a816cada6877d6bc19789073f7a8e7f5aa0f557e4e37899',
    'lock differs from the reviewed EXP-01 snapshot');
  const local = JSON.parse(readFileSync(new URL('package.json', import.meta.url)));
  assert.deepEqual(local.dependencies, packages[''].dependencies);
  const api = await import('@earendil-works/pi-durable');
  const sqlite = await import('@earendil-works/pi-durable/storage/sqlite/node');
  const names = ['Harness','createRegistry','defineSignal','defineExtension','defineTool','hook','GenerationTask','ToolTask'];
  for (const key of names) assert.ok(api[key], 'missing API: ' + key);
  for (const key of ['createRegistry','defineSignal','defineExtension','defineTool','hook']) {
    assert.equal(typeof api[key], 'function', key);
  }
  // Resolve the same named imports and signal schema used by the child.
  await import('./session.mjs');
  assert.equal(typeof api.Harness.open, 'function');
  assert.equal(typeof sqlite.openNodeSqliteStorage, 'function');
  return { packages: Object.keys(packages).length-1, sources, installs, exports: [...names, 'openNodeSqliteStorage'],
    sha256 };
}

async function stage(record, input, killAt) {
  const started = performance.now();
  const child = fork(new URL('run.mjs', import.meta.url), ['child'], {
    env: { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir() },
    execArgv: [], windowsHide: true,
  });
  const log = { step: input.step, pid: child.pid };
  record.stages.push(log);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { log.timeout = true; child.kill('SIGKILL'); }, 20000);
    child.on('message', data => {
      log.data = data;
      if (data.barrier) log.killed = child.kill('SIGKILL');
    });
    child.once('error', error => { log.issue = error.code; });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      Object.assign(log, { code, signal, ms: Math.round(performance.now()-started) });
      if (log.timeout || log.issue || !log.data || log.data.failure ||
        (killAt ? !log.killed || signal !== 'SIGKILL' || log.data.barrier !== killAt : code !== 0)) {
        reject(Error(input.step + ': ' + (log.data?.message ?? 'child failed or missed barrier')));
      } else resolve();
    });
    child.send(input);
  });
  if (!killAt) {
    assert.equal(log.data.closed, true);
    if (input.step !== 'writers') assert.deepEqual(log.data.reports, []);
  }
  return log.data;
}

function checkDone(result) {
  assert.equal(result.status, 'done');
  assert.equal(result.history.at(-1).text, 'answer-' + result.session);
  assert.deepEqual(result.reports, []);
  assert.equal(result.tasks.length, 0);
}
function checkRestored(prior, result) {
  checkDone(result);
  assert.equal(result.submission, prior.submission);
  assert.deepEqual(result.restored.map(t => t.id), prior.tasks.map(t => t.id));
  for (const task of prior.tasks) {
    const reopened = result.reopen.tasks.find(t => t.id === task.id);
    assert.equal(reopened.kind, task.kind);
    assert.equal(reopened.phase, task.phase);
  }
  for (const task of result.restored) assert.equal(task.status, 'terminal');
}
function counts(result, execute, writes) {
  assert.deepEqual([result.execute, result.invoke, result.effects], [execute, writes, writes]);
}
const tool = state => state.tasks.find(t => t.kind === 'pi.tool');
const output = state => state.history.find(e => e.kind === 'pi.tool-result');

async function run(record, dir) {
  const { scenario } = record;
  const call = (step, previous, kill, session) => stage(record, { dir, scenario, step, previous, session }, kill);
  switch (scenario) {
    case 'contract':
      record.result = await contract();
      return;
    case 'normal': {
      const a = await call('normal');
      checkDone(a);
      const reopened = await call('read', a);
      checkDone(reopened);
      assert.deepEqual(reopened.history, a.history);
      assert.equal(reopened.retry, a.submission);
      assert.equal(reopened.old.id, a.history.at(-1).task);
      assert.equal(reopened.old.status, 'terminal');
      assert.equal(reopened.model, 1);
      const b = await call('normal', null, null, 'B');
      checkDone(b);
      assert.equal(b.history.length, 2);
      assert.equal(b.model, 2);
      counts(b, 0, 0);
      return;
    }
    case 'dedup': {
      const d = await call('dedup');
      checkDone(d);
      assert.equal(new Set([...d.ids,d.conflict]).size, 1);
      assert.notEqual(d.other, d.submission);
      assert.equal(d.otherStatus, 'done');
      assert.equal(d.history.filter(e => e.kind === 'pi.user').length, 2);
      assert.equal(d.model, 2);
      counts(d, 0, 0);
      return;
    }
    case 'inbox': {
      const r = record.result = inbox(dir);
      assert.deepEqual(r.initial, [0,0]);
      assert.deepEqual(r.race, [1,null]);
      assert.deepEqual([r.expired,r.next,r.stale,r.valid,r.duplicate,r.rows.length], [0,2,0,1,0,1]);
      return;
    }
    case 'writers': {
      const r = await call('writers');
      assert.equal(r.afterRace.filter(e => e.kind === 'pi.user').length, 1);
      if (r.race.every(v => v !== 'done')) {
        assert.ok(['owner','rival'].includes(r.recheck.key));
        assert.equal(r.recheck.original, r.recheck.retry);
        assert.equal(r.recheck.status, 'done');
        assert.equal(r.recheck.users, 1);
      }
      assert.equal(r.takeover, 'done');
      assert.notEqual(r.stale, 'done');
      assert.deepEqual(r.epochs, [1,2]);
      assert.notEqual(r.formerWhilePeerOpen, 'done', 'SDK accepted a write from the holder of expired host epoch 1');
      assert.equal(r.race.filter(v => v === 'done').length, 1);
      return;
    }
    case 'exclusive': {
      const db = new DatabaseSync(join(dir, 'host.sqlite'));
      try {
        db.exec(`CREATE TABLE barrier(name TEXT PRIMARY KEY, value INTEGER);
          CREATE TABLE owner(epoch INTEGER);
          INSERT INTO owner VALUES (0);`);
      } finally { db.close(); }
      // Always wait for both forks to exit before removing the shared directory.
      const results = await Promise.allSettled([call('host-A'), call('host-B')]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      assert.notEqual(record.stages[0].pid, record.stages[1].pid);
      const byRole = role => results.find(r => r.value.role === role).value;
      const former = byRole('former'), next = byRole('successor');
      assert.deepEqual([former.epoch, former.current, next.epoch], [1,2,2]);
      assert.deepEqual([former.opens, next.opens, former.models, next.models], [1,1,1,1]);
      assert.equal(former.dispatch, 'stale');
      assert.equal(former.staleCommits, 0);
      assert.equal(next.blockedWhilePending, true);
      assert.deepEqual(former.beforeTransfer, next.beforeResume);
      assert.equal(next.retry, former.submission);
      assert.notEqual(next.next, next.retry);
      assert.equal(next.final.filter(([, kind]) => kind === 'pi.user').length, 2);
      assert.equal(next.final.filter(([, kind]) => kind === 'pi.assistant').length, 2);
      return;
    }
    case 'windows': {
      const trace = record.result = windows(dir);
      assert.deepEqual(trace.map(s => s.intents[0]?.state), [undefined,'approved','inflight','inflight','unknown']);
      assert.equal(trace.at(-1).effects, 0);
      return;
    }
    case 'before': case 'request': case 'response': {
      const cut = await call('start', null, scenario);
      assert.equal(cut.tasks[0].kind, 'pi.generation');
      assert.equal(cut.tasks[0].phase, 'request');
      assert.equal(cut.model, scenario === 'before' ? 0 : 1);
      const done = await call('recover', cut);
      checkRestored(cut, done);
      assert.equal(done.model, cut.model+1);
      counts(done, 0, 0);
      return;
    }
  }
  const parked = await call('park');
  assert.equal(tool(parked).status, 'sleeping');
  assert.equal(tool(parked).phase, 'call');
  counts(parked, 0, 0);
  const crash = ['intent','known','lost','unavailable','receipt','prewrite','expire-on-resume'].includes(scenario);
  const signalled = await call('signal', parked, crash ? scenario : undefined);
  if (!crash) {
    assert.equal(signalled.signal, 'delivered');
    assert.equal(tool(signalled.reopen).id, tool(parked).id);
    checkRestored(parked, signalled);
    assert.equal(output(signalled).task, tool(parked).id);
    if (scenario === 'duplicate') {
      assert.equal(signalled.again, 'duplicate');
      assert.equal(signalled.late, 'closed');
    }
    if (['denied','expired','args','actor','rewrite'].includes(scenario)) {
      counts(signalled, scenario === 'rewrite' ? 1 : 0, 0);
      assert.ok(signalled.events.includes(scenario === 'rewrite' ? 'args' : scenario));
      assert.equal(output(signalled).error, true);
      return;
    }
  }
  let done = signalled;
  if (crash) {
    const cut = signalled;
    const safe = ['prewrite','expire-on-resume'].includes(scenario);
    if (scenario === 'intent') {
      counts(cut, 0, 0);
      assert.equal(tool(cut).phase, 'call');
      assert.equal(cut.intents[0].state, 'approved');
    } else if (scenario === 'known') {
      counts(cut, 1, 1);
      assert.equal(output(cut).text, cut.intents[0].receipt);
      assert.equal(cut.intents[0].state, 'confirmed');
    } else {
      counts(cut, 1, safe ? 0 : 1);
      assert.equal(tool(cut).phase, 'execute');
      assert.equal(tool(cut).id, tool(parked).id);
      assert.equal(tool(cut).replay, safe ? 'safe' : 'unsafe');
    }
    done = await call('recover', cut);
    checkRestored(cut, done);
    if (scenario === 'expire-on-resume') {
      counts(done, 2, 0);
      assert.equal(done.intents[0].state, 'expired');
      assert.equal(output(done).error, true);
      return;
    }
    if (['lost','unavailable','receipt'].includes(scenario)) {
      counts(done, 1, 1);
      assert.ok(done.events.includes('interrupted'));
      assert.equal(output(done).error, true);
      if (scenario !== 'receipt') {
        assert.equal(done.reopen.intents[0].state, 'unknown');
        assert.equal(done.beforeQuery.intents[0].state, 'unknown');
        counts(done.beforeQuery, 1, 1);
        assert.equal(done.reconciled, scenario === 'lost' ? 'confirmed' : 'unknown');
      } else assert.equal(done.intents[0].state, 'confirmed');
      return;
    }
  }
  counts(done, scenario === 'prewrite' ? 2 : 1, 1);
  assert.equal(done.intents[0].state, 'confirmed');
  assert.equal(output(done).text, 'ack-' + tool(parked).id);
  assert.equal(output(done).text, done.intents[0].receipt);
}

if (process.argv[2] === 'child') {
  process.once('message', async input => {
    const guard = setTimeout(() => process.exit(2), 22000);
    try {
      if (input.scenario === 'exclusive') {
        const { compete } = await import('./ownership.mjs');
        process.send(await compete(input));
      } else {
        const { probe } = await import('./session.mjs');
        process.send(await probe(input));
      }
    } catch (error) {
      process.send({ failure: error.name, message: error.message.slice(0, 150), reports: error.reports });
      process.exitCode = 1;
    } finally { clearTimeout(guard); process.disconnect(); }
  });
} else {
  const selected = process.argv.slice(2);
  const ids = new Set(['01', ...(selected.length ? selected : Object.keys(cases).sort())]);
  for (const id of ids) assert.ok(Object.hasOwn(cases, id), 'use EXP suffix 01..10');
  let verified = false;
  for (const id of ids) for (const scenario of cases[id]) {
    const dir = mkdtempSync(join(tmpdir(), 'everdot-p0-'));
    const started = performance.now();
    const record = { exp: id, scenario, at: new Date().toISOString(), node: process.version,
      platform: [process.platform, process.arch, release()], stages: [] };
    try {
      if (!verified && !['contract','inbox','windows'].includes(scenario)) {
        record.verdict = 'blocked';
        record.detail = 'EXP-01 prerequisite failed';
        process.exitCode = 1;
        continue;
      }
      await run(record, dir);
      if (scenario === 'contract') verified = true;
      record.verdict = 'pass';
    } catch (error) {
      record.verdict = 'fail';
      record.detail = error.message.slice(0, 250);
      process.exitCode = 1;
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      record.ms = Math.round(performance.now() - started);
      console.log(JSON.stringify(record));
    }
  }
}
