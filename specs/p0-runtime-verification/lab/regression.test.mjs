import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

function inject(fault, ...selection) {
  const result = spawnSync(process.execPath, ['--import', './inject.mjs', 'run.mjs', ...selection], {
    cwd: new URL('.', import.meta.url), encoding: 'utf8', windowsHide: true, timeout: 60000,
    env: { ...process.env, P0_TEST_FAULT: fault },
  });
  assert.ifError(result.error);
  assert.match(result.stderr, new RegExp('injected-' + fault));
  const rows = result.stdout.trim().split('\n').map(JSON.parse);
  const forks = result.stderr.match(/forked-child/g)?.length ?? 0;
  console.log(JSON.stringify({ fault, selection, exit: result.status, forks,
    verdicts: rows.map(r => [r.scenario, r.verdict, r.detail]) }));
  return { rows, forks, exit: result.status };
}

test('R2: a real Storage.close rejection fails EXP-02 and reaches the parent', () => {
  const { rows, exit } = inject('close', '02');
  const normal = rows.find(r => r.exp === '02');
  assert.equal(normal.verdict, 'fail');
  assert.equal(exit, 1);
  assert.equal(normal.stages.length, 1);
  const [failed] = normal.stages;
  assert.equal(failed.code, 1);
  assert.match(failed.data.message, /injected storage close failure/);
  assert.ok(failed.data.reports.includes('storage_failed'));
});

for (const selection of [['01','02'], ['02'], ['02','01','04','10'], []]) {
  test('R3: missing license blocks SDK forks for ' + selection.join(' '), () => {
    const { rows, forks, exit } = inject('license', ...selection);
    assert.equal(exit, 1);
    assert.equal(forks, 0);
    assert.equal(rows[0].exp, '01');
    assert.equal(rows[0].verdict, 'fail');
    assert.equal(rows[1].scenario, 'normal');
    if (!selection.length) assert.equal(rows.length, 24);
    for (const row of rows.slice(1)) {
      if (['inbox','windows'].includes(row.scenario)) assert.equal(row.verdict, 'pass');
      else {
        assert.equal(row.verdict, 'blocked');
        assert.match(row.detail, /EXP-01/);
        assert.deepEqual(row.stages, []);
      }
    }
  });
}
