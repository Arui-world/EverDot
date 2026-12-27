import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Hono } from "hono";
import { routes } from "../../dist/apps/server/src/approvals.js";
import { openControl } from "../../dist/apps/server/src/control.js";
import { reconcileExisting } from "../../dist/apps/server/src/reconcile.js";
import { vault } from "../../dist/packages/evidence/src/vault.js";
import { ledger } from "../../dist/packages/worker/src/ledger.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { acquireWriter } from "../../dist/packages/worker/src/writer.js";
import { execute, inspectSession } from "../../dist/packages/runtime/src/session.js";
import { keys, local, proposal } from "./private.mjs";
import { request } from "./fixture.mjs";

function api(store, config) {
  const app = new Hono();
  routes(app, store, config, () => assert.fail());
  return (path) => request(app, config, null, path);
}
test("AC02.4 P2-R1 offline recovery only uses registered keys across rotation", (t) => {
  const { config, connections, decide, invoke, source, writer, db, artifact, card } = proposal(t);
  decide();
  assert.throws(
    () =>
      invoke(source, (p) => {
        if (p === "effect") throw Error("before C4");
      }),
    /before C4/,
  );
  db.exec("UPDATE binding SET enabled=0");
  writer.release();
  const bytes = readFileSync(artifact);
  const versions = { ...config.keys.versions, v2: keys().versions.v1 };
  const ring = { active: "v2", versions };
  const rotated = openControl({ ...config, keys: ring });
  connections.add(rotated.db);
  assert.equal(rotated.authorized(), false);
  const snapshot = () =>
    ["installation", "effect", "audit"].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  const original = snapshot();
  assert.equal(original[1][0].status, "inflight");
  for (const bad of [
    { active: "v2", versions: { v2: versions.v2 } },
    { active: "v2", versions: { ...versions, v2: keys().versions.v1 } },
    { active: "v3", versions: { ...versions, v3: keys().versions.v1 } },
  ]) {
    assert.throws(() => reconcileExisting(config.dir, bad), /key/);
    assert.deepEqual(snapshot(), original);
  }
  for (let n = 0; n < 2; n++) reconcileExisting(config.dir, ring);
  const i = rotated.approvals.byId(card.id);
  assert.equal(i.status, "confirmed");
  assert.equal(rotated.approvals.verify(i).text, source.text);
  assert.deepEqual(readFileSync(artifact), bytes);
  assert.equal(db.prepare("SELECT count(*) n FROM audit WHERE kind='claimed'").get().n, 1);
});

for (const fault of ["object", "result", "key"])
  test(`AC03.2 P2-R2 fail closed at all four read endpoints on ${fault} damage`, async (t) => {
    const { store, config, book, source, card, decide, invoke, artifact, db, job } = proposal(
      t,
      "private-synthetic-value",
    );
    decide();
    assert.equal(invoke(), "confirmed");
    const get = api(store, config);
    const paths = [
      `/evidence/${card.target}`,
      `/audit/runs/${job.run}`,
      `/approvals/${card.id}`,
      `/messages/${job.id}/approvals`,
    ];
    for (const path of paths) assert.ok((await (await get(path)).text()).includes(source.text));
    if (fault === "object") writeFileSync(artifact, "damaged");
    if (fault === "result") db.exec("UPDATE effect SET result='damaged'");
    const reader =
      fault === "key"
        ? api(
            {
              ...store,
              approvals: ledger(db, store.write, store.session, vault(config.dir, keys())),
            },
            config,
          )
        : get;
    const prior = book.byId(card.id),
      bytes = readFileSync(artifact);
    let errors = 0;
    for (const [index, path] of paths.entries()) {
      const res = await reader(path);
      assert.equal(res.status, index === 0 ? 503 : 200);
      const json = await res.json();
      assert.equal(JSON.stringify(json).includes(source.text), false);
      assert.equal(JSON.stringify(json).includes(card.target), false);
      if (index === 0) assert.equal(json.error, "integrity_error");
      else {
        const detail = json.approval ?? json[0] ?? json;
        assert.equal(detail.integrityError, true);
        assert.equal(detail.effect, "confirmed");
        assert.equal(index === 1 ? detail.receipt : detail.evidence, null);
      }
      assert.equal(
        db.prepare("SELECT count(*) n FROM audit WHERE kind='integrity_error'").get().n,
        ++errors,
      );
    }
    assert.deepEqual(book.byId(card.id), prior);
    assert.deepEqual(readFileSync(artifact), bytes);
    assert.equal(
      db.prepare("SELECT count(*) n FROM audit WHERE kind='execute_entered'").get().n,
      1,
    );
  });

for (const point of ["before", "claimed", "invoke", "normal"])
  test(`AC01.3 P2-R3 clock at ${point}`, (t) => {
    const { store, config, writer, source, job, card, db, artifact, decide } = proposal(t);
    const objects = vault(config.dir, config.keys);
    const create = t.mock.method(objects, "create");
    const book = ledger(db, store.write, store.session, objects);
    decide();
    let now = card.created + 5000;
    t.mock.method(Date, "now", () => now);
    if (point === "before") now = card.created - 1;
    let hit = 0;
    const send = () =>
      book.invoke(job, source, writer.check, (p) => {
        if (p === point) {
          hit++;
          now--;
        }
      });
    if (point === "normal") assert.equal(send(), "confirmed");
    else assert.throws(send, /clock|permission/);
    assert.equal(hit, Number(["claimed", "invoke"].includes(point)));
    assert.equal(create.mock.callCount(), Number(point === "normal"));
    assert.equal(existsSync(artifact), point === "normal");
    if (point === "before") assert.equal(book.byId(card.id).status, "ready");
    else if (point !== "normal") {
      now = card.created + 6000;
      assert.equal(book.byId(card.id).status, "inflight");
      assert.equal(send(), "blocked");
      writer.release();
      book.reconcile(true);
      assert.equal(book.byId(card.id).status, "unknown");
      assert.equal(book.byId(card.id).state, "consumed");
      assert.equal(create.mock.callCount(), 0);
    }
  });

test("AC03.2 P2-R4 audit retains committed generations through reopen and reclaim", async (t) => {
  const { store, connect, config } = local(t);
  store.accept({ key: "x", text: "synthetic" });
  const w = consumer(store),
    job = w.claim();
  for (let n = 0; n < 2; n++) await inspectSession(store, w, job);
  assert.ok(w.settle(job, "pending", null, () => {}));
  const next = w.claim();
  store.db.exec(
    "CREATE TEMP TRIGGER reject_history BEFORE INSERT ON audit WHEN NEW.actor='worker' BEGIN SELECT RAISE(IGNORE); END",
  );
  assert.throws(() => acquireWriter(store, w, next), /audit failure/);
  store.db.exec("DROP TRIGGER reject_history");
  const host = acquireWriter(store, w, next);
  try {
    assert.equal(acquireWriter(store, w, next), null);
  } finally {
    host.release();
  }
  const get = api(connect(), config);
  const audit = await (await get(`/audit/runs/${job.run}`)).json();
  assert.deepEqual(
    audit.runs.map((r) => [r.id, r.epoch, r.writerGenerations]),
    [
      [job.run, job.epoch, [1, 2]],
      [next.run, next.epoch, [3]],
    ],
  );
});

for (const point of ["claimed", "private_object:confirmed"])
  test(`AC02.2 P2 review retains queue after rollback of ${point}`, async (t) => {
    const { store, config, connect } = local(t);
    const event = store.accept({ key: "one", text: "/save synthetic" }).id;
    store.accept({ key: "two", text: "later" });
    const calls = [];
    const options = { publish: () => assert.fail(), checkpoint: (p) => calls.push(p) };
    async function pump(s) {
      const w = consumer(s),
        job = w.claim();
      if (job) {
        assert.equal(job.id, event);
        await execute(s, w, job, options);
      }
    }
    await pump(store);
    const card = store.approvals.byEvent(event);
    const vote = { action: "approve", key: "d", revision: 1, digest: card.digest };
    const app = new Hono();
    routes(app, store, config, () => {});
    const url = `/approvals/${card.id}`;
    assert.equal((await request(app, config, vote, `${url}/decisions`)).status, 200);
    store.db.exec(
      `CREATE TEMP TRIGGER reject_step BEFORE INSERT ON audit WHEN NEW.kind='${point}' BEGIN SELECT RAISE(ABORT,'fault'); END`,
    );
    await pump(store);
    store.db.exec("DROP TRIGGER reject_step");
    const beforeClaim = point === "claimed";
    assert.equal(store.approvals.byId(card.id).status, beforeClaim ? "ready" : "inflight");
    for (let n = 0; n < 2; n++) {
      reconcileExisting(config.dir, config.keys);
      await pump(connect());
    }
    assert.deepEqual(
      store.read().map((r) => r.state),
      ["review", "pending"],
    );
    const current = await (await request(app, config, null, url)).json();
    const result = await request(
      app,
      config,
      { action: "revoke", key: "r", revision: current.revision, digest: current.digest },
      `${url}/decisions`,
    );
    assert.equal(result.status, beforeClaim ? 200 : 409);
    assert.equal(store.approvals.byId(card.id).status, beforeClaim ? "closed" : "confirmed");
    assert.equal(calls.filter((p) => p === "invoke").length, Number(!beforeClaim));
    assert.equal(consumer(connect()).claim(), null);
  });
