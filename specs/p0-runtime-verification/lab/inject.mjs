// Loaded only in isolated regression processes via --import.
import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const fault = process.env.P0_TEST_FAULT;
if (process.send) {
  if (fault === 'close') {
    const { SqliteStorage } = await import('@earendil-works/pi-durable/storage/sqlite');
    const original = SqliteStorage.prototype.close;
    SqliteStorage.prototype.close = async function (...args) {
      await original.apply(this, args);
      process.stderr.write('injected-close\n');
      throw Error('injected storage close failure');
    };
  }
} else {
  const read = fs.readFileSync;
  fs.readFileSync = function (file, ...args) {
    const data = read.call(this, file, ...args);
    if (fault !== 'license' || !String(file).endsWith('/package-lock.json')) return data;
    const json = JSON.parse(data);
    delete json.packages['node_modules/@earendil-works/pi-durable'].license;
    process.stderr.write('injected-license\n');
    return JSON.stringify(json);
  };
  const fork = cp.fork;
  cp.fork = (file, args, options) => {
    process.stderr.write('forked-child\n');
    return fork(file, args, { ...options, env: { ...options.env, P0_TEST_FAULT: fault },
      execArgv: ['--import', import.meta.url] });
  };
  syncBuiltinESMExports();
}
