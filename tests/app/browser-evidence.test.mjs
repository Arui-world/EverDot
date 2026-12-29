import test from "node:test";
import assert from "node:assert/strict";
import { crc32, deflateSync } from "node:zlib";
import { join } from "node:path";
import { readFileSync, truncateSync, writeFileSync } from "node:fs";
import { fixture } from "./fixture.mjs";
import { keys } from "./private.mjs";
import { openBrowserControl } from "../../dist/apps/server/src/control.js";
import { command, tick } from "../../dist/packages/worker/src/goals.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { acquireWriter } from "../../dist/packages/worker/src/writer.js";
import { parseBrowserGoal } from "../../dist/packages/core/src/browser.js";
import { browserEvidence } from "../../dist/packages/worker/src/browser-evidence.js";
import { browserVault } from "../../dist/packages/evidence/src/browser-vault.js";
import { checkedBytes, sha256 } from "../../dist/packages/evidence/src/browser-content.js";

const sample = Buffer.from("synthetic instructions");
const rule = { type: "download", length: sample.length, digest: sha256(sample) };
function setup(t, type = "download") {
  let writer;
  t.after(() => writer?.release());
  const { config, connections } = fixture(t);
  config.keys = keys();
  const store = openBrowserControl(config, true),
    { db } = store;
  connections.add(db);
  const spec = parseBrowserGoal(
    JSON.stringify({ key: "one", objective: "read", activityId: "garden", result: "browser_read" }),
  );
  const { id: goal } = command(store, spec);
  tick(store);
  const w = consumer(store),
    job = w.claim();
  writer = acquireWriter(store, w, job);
  const { instance } = db
    .prepare("SELECT json_extract(binding,'$[0]') instance FROM browser_instance")
    .get();
  const origin = {
    instance,
    authority: 1,
    dot: config.dot,
    goal,
    version: 1,
    period: 1,
    event: job.id,
    session: store.session,
    submission: 1,
    task: 3,
    call: "one",
    ordinal: type === "download" ? 5 : 6,
    attempt: "attempt",
    page: sha256(Buffer.from("detail")),
    conditions: sha256(Buffer.from("garden-v1")),
    type,
  };
  db.prepare("UPDATE event SET submission=1 WHERE id=?").run(job.id);
  db.prepare("INSERT INTO browser_action VALUES('step',?,?,?,1,3,'one','params',?,?)").run(
    job.id,
    origin.ordinal,
    type,
    origin.page,
    origin.conditions,
  );
  db.prepare(
    "INSERT INTO browser_attempt VALUES('attempt','step',?,?,?,1,1,?,?,'execution','ctx',?)",
  ).run(job.id, origin.ordinal, job.run, job.epoch, writer.generation, job.goal.deadline);
  const vault = browserVault(config.dir, config.keys);
  const check = writer.check;
  return {
    db,
    origin,
    vault,
    evidence: browserEvidence(store, vault),
    check,
    path: (key) => join(config.dir, `browser-${key}.enc`),
  };
}
function chunk(name, body) {
  const buf = Buffer.alloc(body.length + 12);
  buf.writeUInt32BE(body.length);
  buf.write(name, 4);
  body.copy(buf, 8);
  buf.writeUInt32BE(crc32(buf.subarray(4, -4)), body.length + 8);
  return buf;
}
function png(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const pixels = Buffer.alloc(width * height * 3);
  for (let i = 0, n = 19; i < pixels.length; i++) {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
    pixels[i] = n >>> 24;
  }
  const rows = Array.from({ length: height }, (_, i) =>
    Buffer.concat([Buffer.of(0), pixels.subarray(i * width * 3, (i + 1) * width * 3)]),
  );
  const data = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return { data, rule: { type: "capture", width, height, pixels: sha256(pixels) } };
}
test("AC01.4 binary ciphertext binds the original bytes, identity, attempt and page", (t) => {
  const { origin, vault, evidence, check, path } = setup(t, "capture");
  const { rule, data } = png(600, 400);
  assert.ok(data.length > 600000);
  const proof = evidence.save(origin, rule, [data], check);
  assert.deepEqual(evidence.read(proof, check), data);
  assert.throws(() => vault.create(proof, vault.version, data));
  for (const other of [
    { period: 2 },
    { goal: "foreign" },
    { dot: "other" },
    { task: 4 },
    { page: sha256(sample) },
    { attempt: "other" },
  ]) {
    assert.throws(() => vault.read({ ...proof, ...other }, vault.version, rule));
    assert.throws(() => evidence.read({ ...proof, ...other }, check));
  }
  const file = path(proof.key);
  const changed = readFileSync(file);
  changed[100] ^= 1;
  writeFileSync(file, changed);
  assert.throws(() => evidence.read(proof, check));
  truncateSync(file, 5);
  assert.throws(() => evidence.recover(proof.key, check));
});
test("AC02.2 PNG dimensions, pixels, framing and stream lengths fail closed", () => {
  const p = png(4, 3);
  assert.deepEqual(checkedBytes([p.data], p.rule), p.data);
  for (const r of [{ width: 3 }, { height: 1081 }, { pixels: sha256(sample) }])
    assert.throws(() => checkedBytes([p.data], { ...p.rule, ...r }));
  for (const bytes of [Buffer.concat([p.data, Buffer.of(1)]), p.data.subarray(0, -1), sample])
    assert.throws(() => checkedBytes([bytes], p.rule));
  const full = Buffer.alloc(65536, 65);
  const expected = { ...rule, digest: sha256(full), length: 65536 };
  assert.deepEqual(checkedBytes([full], expected), full);
  assert.throws(() => checkedBytes([full, sample], expected));
  const invalid = Buffer.of(255);
  assert.throws(() => checkedBytes([invalid], { ...rule, digest: sha256(invalid), length: 1 }));
});
test("AC02.2 an over-limit stream stops at the offending chunk and leaves no registered original", (t) => {
  const { origin, evidence, check, db } = setup(t);
  let consumed = 0;
  function* stream() {
    consumed++;
    yield Buffer.alloc(65536);
    consumed++;
    yield sample;
    consumed++;
    yield sample;
  }
  assert.throws(() => evidence.save(origin, rule, stream(), check));
  assert.equal(consumed, 2);
  assert.equal(
    db.prepare("SELECT count(*) n FROM browser_object WHERE fileIdentity IS NOT NULL").get().n,
    0,
  );
});
test("AC03.1 recover only the original after fsync, never publish an unregistered object", (t) => {
  const { origin, evidence, check, db, path } = setup(t);
  assert.throws(
    () =>
      evidence.save(origin, rule, [sample], check, () => {
        throw Error("crash");
      }),
    /crash/,
  );
  const row = db.prepare("SELECT * FROM browser_object").get();
  const proof = JSON.parse(row.source).proof;
  assert.equal(row.fileIdentity, null);
  assert.throws(() => evidence.read(proof, check));
  assert.ok(!readFileSync(path(proof.key)).includes(sample));
  assert.deepEqual(evidence.recover(row.id, check), proof);
  assert.deepEqual(evidence.recover(row.id, check), proof);
  assert.throws(() => evidence.save(origin, rule, [sample], check));
  assert.deepEqual(evidence.read(proof, check), sample);
  assert.throws(() => db.exec("UPDATE browser_object SET source='invalid'"));
});
test("AC03.2 revoked authority never regains access to an original", (t) => {
  const { origin, evidence, check, db } = setup(t);
  const proof = evidence.save(origin, rule, [sample], check);
  db.exec("UPDATE binding SET enabled=0;UPDATE binding SET enabled=1");
  assert.throws(() => evidence.read(proof, () => {}));
});
