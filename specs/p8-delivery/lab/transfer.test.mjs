import { test } from "node:test";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import {
  copyFileSync,
  cpSync,
  renameSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import assert from "node:assert/strict";
import { fixture } from "../../../tests/app/fixture.mjs";
import { keys } from "../../../tests/app/private.mjs";
import { initializeDelivery, openDelivery } from "../../../dist/apps/server/src/delivery.js";
import { migrateDelivery } from "../../../dist/apps/server/src/migration.js";
import { openControl } from "../../../dist/apps/server/src/control.js";
import { reconcileExisting } from "../../../dist/apps/server/src/reconcile.js";
import { parseGoal } from "../../../dist/packages/core/src/goal.js";
import { command, tick, getGoal } from "../../../dist/packages/worker/src/goals.js";
import { consumer } from "../../../dist/packages/worker/src/inbox.js";
import { dispatch, enqueue } from "../../../dist/packages/worker/src/outbox.js";
import { execute } from "../../../dist/packages/runtime/src/session.js";

async function run(s) {
  const w = consumer(s),
    job = w.claim();
  assert.ok(job);
  assert.equal(await execute(s, w, job, { publish: (x) => enqueue(s, job, x) }), true);
  return job.id;
}
async function setup(t) {
  const { config } = fixture(t);
  config.principal = "test_user";
  config.dot = "test_dot";
  config.host = fixture(t).config.dir;
  config.backup = fixture(t).config.dir;
  config.keys = keys();
  const to = fixture(t).config.dir;
  const id = randomUUID(),
    pin = initializeDelivery(config);
  const open = (dir = config.dir, key = pin) => openDelivery({ ...config, dir }, key, () => {});
  const original = open();
  const s = original.control;
  let event, goal, card;
  try {
    const spec = {
      key: "original",
      objective: "synthetic",
      count: 1,
      result: "private_text",
      text: "offline",
    };
    goal = command(s, parseGoal(JSON.stringify(spec), true)).id;
    tick(s);
    event = await run(s);
    card = s.approvals.byEvent(event);
    assert.equal(card.state, "pending");
  } finally {
    original.close();
  }
  const transfer = async (action, point, fail = false, now, late = false) => {
    const child = fork(new URL("./transfer.mjs", import.meta.url), [], {
      execArgv: [],
      silent: true,
    });
    const exit = once(child, "exit");
    try {
      const message = once(child, "message", { signal: AbortSignal.timeout(10000) });
      child.send({ config, pin, action, to, id, point, now, late });
      const [reply] = await Promise.race([message, exit]);
      if (point) {
        assert.deepEqual(reply, { stage: point, id });
        child.kill("SIGKILL");
        assert.deepEqual(await exit, [null, "SIGKILL"]);
        return;
      }
      assert.equal((await exit)[0], 0);
      if (fail) {
        assert.ok(reply.failure);
        return;
      }
      assert.ok(reply.result, reply.failure);
      return reply.result;
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill();
    }
  };
  function denied(dir, key = pin) {
    // Compare every file, including the Pi submissions, control ledger and
    // sidecars, without opening SQLite on a partially committed candidate.
    const snapshot = () =>
      readdirSync(dir)
        .sort()
        .map((name) => [
          name,
          createHash("sha256")
            .update(readFileSync(join(dir, name)))
            .digest("hex"),
        ]);
    const before = snapshot();
    assert.throws(() => open(dir, key));
    assert.throws(() => openControl({ ...config, dir }));
    assert.throws(() => reconcileExisting(dir, config.keys));
    assert.throws(() => reconcileExisting(dir, config.keys, config.host, key));
    assert.deepEqual(snapshot(), before);
  }
  return { config, pin, to, id, transfer, open, denied, event, goal, card };
}
const effects = (dir) => readdirSync(dir).filter((f) => f.startsWith("artifact-")).length;
test("V01 SR01 activation retains original card and operation, rejects source and old PIN", async (t) => {
  const { config, pin, to, transfer, open, denied, event, goal, card } = await setup(t);
  await transfer("seal");
  denied(config.dir);
  await transfer("prepare");
  denied(to);
  const active = await transfer("activate");
  assert.notEqual(active.pin, pin);
  assert.equal((await transfer("status")).pin, active.pin);
  denied(config.dir);
  denied(config.dir, active.pin);
  denied(to, pin);
  await transfer("activate", undefined, true);
  reconcileExisting(to, config.keys, config.host, active.pin);
  const vote = (store) =>
    store.write(() =>
      store.approvals.decision(card.id, {
        action: "approve",
        key: "original-vote",
        digest: card.digest,
        revision: card.revision,
      }),
    );
  const next = open(to, active.pin),
    s = next.control;
  try {
    assert.deepEqual(s.approvals.byEvent(event), card);
    assert.equal(getGoal(s.db, goal).state, "waiting_approval");
    assert.equal(effects(to), 0);
    assert.equal(consumer(s).claim(), null);
    assert.equal(vote(s).state, "approved");
    assert.equal(await run(s), event);
    assert.equal(dispatch(s), true);
  } finally {
    next.close();
  }
  for (let i = 0; i < 2; i++) {
    const next = open(to, active.pin),
      s = next.control;
    try {
      assert.ok(vote(s).duplicate);
      assert.equal(dispatch(s), false);
      assert.equal(getGoal(s.db, goal).state, "completed");
      assert.equal(s.approvals.byEvent(event).effectKey, card.effectKey);
      assert.equal(
        s.db.prepare("SELECT count(*) n FROM audit WHERE event=? AND kind='claimed'").get(event).n,
        1,
      );
      assert.equal(s.db.prepare("SELECT count(*) n FROM visible WHERE event=?").get(event).n, 1);
      assert.equal(effects(to), 1);
      assert.equal(effects(config.dir), 0);
    } finally {
      next.close();
    }
  }
});
for (const point of [
  "backup",
  "sealed",
  "copying",
  "mapping",
  "committed",
  "prepared",
  "switching",
  "activated",
]) {
  test(`V01 interrupt ${point} and attempt both directories twice`, async (t) => {
    const { config, to, transfer, denied, pin, open } = await setup(t);
    if (point === "sealed" || point === "backup") await transfer("seal", point);
    else {
      await transfer("seal");
      if (["copying", "mapping", "committed", "prepared"].includes(point))
        await transfer("prepare", point);
      else {
        await transfer("prepare");
        await transfer("activate", point);
      }
    }
    for (let n = 0; n < 2; n++) {
      denied(config.dir);
      denied(to, pin);
      const status = await transfer("status");
      if (point === "activated") {
        assert.equal(status.phase, "active");
        const p = open(to, status.pin);
        try {
          assert.equal(p.control.db.prepare("SELECT count(*) n FROM visible").get().n, 0);
        } finally {
          p.close();
        }
      } else assert.notEqual(status.phase, "active");
      assert.equal(effects(config.dir) + effects(to), 0);
    }
  });
}
function inject(dir, sql, ...params) {
  const db = new DatabaseSync(join(dir, "control.db"));
  try {
    assert.equal(db.prepare(sql).run(...params).changes, 1);
  } finally {
    db.close();
  }
}

for (const fault of [
  "archive",
  "other database",
  "identical replacement",
  "revoked",
  "expired",
  "pending effect",
  "lost host receipt",
]) {
  test(`V01 rejects ${fault} at activation twice`, async (t) => {
    const { config, to, id, pin, event, card, transfer, denied } = await setup(t);
    await transfer("seal");
    await transfer("prepare");
    if (fault === "archive") writeFileSync(join(config.backup, "control.db"), "damaged");
    if (fault === "other database") {
      const other = await setup(t);
      copyFileSync(join(other.config.dir, "control.db"), join(to, "control.db"));
    }
    if (fault === "identical replacement") {
      const path = join(
        to,
        readdirSync(to).find((f) => f.endsWith(event)),
      );
      copyFileSync(path, `${path}.copy`);
      renameSync(`${path}.copy`, path);
    }
    if (fault === "revoked") inject(config.dir, "UPDATE binding SET enabled=0");
    if (fault === "pending effect")
      inject(config.dir, "INSERT INTO effect(id,status) VALUES(?,'unknown')", card.id);
    if (fault === "expired") t.mock.timers.enable({ apis: ["Date"], now: card.expires + 1 });
    if (fault === "lost host receipt")
      renameSync(join(config.host, "4.json"), join(config.host, "lost"));
    for (let n = 0; n < 2; n++) {
      await assert.rejects(migrateDelivery(config, pin, "activate", to, id));
      if (fault !== "expired") await assert.rejects(migrateDelivery(config, pin, "abort", to, id));
      denied(config.dir);
      denied(to);
      assert.equal(effects(config.dir) + effects(to), 0);
    }
  });
}
test("V01 refuses an approval without the original parked handoff", async (t) => {
  const { config, pin, to, id } = await setup(t);
  inject(config.dir, "UPDATE approval SET parked=0");
  await assert.rejects(migrateDelivery(config, pin, "seal", to, id));
  assert.deepEqual(readdirSync(config.backup), []);
  assert.deepEqual(readdirSync(to), []);
  assert.equal(effects(config.dir), 0);
});
test("V01 live owner, wrong keys and preexisting unknown block seal", async (t) => {
  const { config, card, pin, to, id, open, transfer } = await setup(t);
  const p = open();
  try {
    await transfer("seal", undefined, true);
  } finally {
    p.close();
  }
  await assert.rejects(migrateDelivery({ ...config, keys: keys() }, pin, "seal", to, id));
  inject(config.dir, "INSERT INTO effect(id,status) VALUES(?,'unknown')", card.id);
  await transfer("seal", undefined, true);
  assert.deepEqual(readdirSync(to), []);
  const s = open();
  try {
    assert.equal(consumer(s.control).claim(), null);
    assert.equal(dispatch(s.control), false);
    assert.equal(effects(config.dir), 0);
  } finally {
    s.close();
  }
});
test("V01 old copies, changed authority and missing marker cannot acquire writes", async (t) => {
  const { config, to, pin, denied, transfer } = await setup(t);
  const stale = fixture(t).config.dir;
  cpSync(config.dir, stale, { recursive: true });
  await transfer("seal");
  await transfer("prepare");
  const next = await transfer("activate");
  for (let n = 0; n < 2; n++) {
    denied(stale, pin);
    denied(stale, next.pin);
    denied(config.dir, pin);
    await transfer("activate", undefined, true);
  }
  renameSync(join(stale, "delivery-host.db"), join(stale, "absent"));
  denied(stale, pin);
  const path = join(config.host, "5.json");
  const current = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...current, at: current.at - 1 }));
  denied(to, next.pin);
  assert.equal(effects(to) + effects(config.dir) + effects(stale), 0);
});
test("V01 delivered evidence survives abort and later cutover, new goal works", async (t) => {
  const { open, card, config, pin, to, transfer, event, denied } = await setup(t);
  const profile = open(),
    s = profile.control;
  try {
    s.write(() =>
      s.approvals.decision(card.id, {
        action: "approve",
        key: "prior",
        digest: card.digest,
        revision: card.revision,
      }),
    );
    assert.equal(await run(s), event);
    assert.equal(dispatch(s), true);
  } finally {
    profile.close();
  }
  await transfer("seal");
  await transfer("prepare");
  assert.equal((await transfer("abort")).pin, pin);
  denied(to);
  const original = open();
  try {
    assert.equal(dispatch(original.control), false);
  } finally {
    original.close();
  }
  await transfer("seal", undefined, true);
  const next = fixture(t).config.dir,
    key = randomUUID();
  const secondConfig = { ...config, backup: fixture(t).config.dir };
  const move = (action) => migrateDelivery(secondConfig, pin, action, next, key);
  await move("seal");
  await move("prepare");
  const active = await move("activate");
  await assert.rejects(move("abort"));
  denied(config.dir);
  const now = open(next, active.pin),
    store = now.control;
  try {
    assert.equal(dispatch(store), false);
    assert.equal(store.approvals.verify(store.approvals.byEvent(event)).text, "offline");
    const spec = {
      key: "fresh",
      objective: "after",
      count: 1,
      result: "private_text",
      text: "new",
    };
    const id = command(store, parseGoal(JSON.stringify(spec), true)).id;
    tick(store);
    const second = await run(store),
      a = store.approvals.byEvent(second);
    store.write(() =>
      store.approvals.decision(a.id, {
        action: "approve",
        key: "next",
        digest: a.digest,
        revision: a.revision,
      }),
    );
    assert.equal(await run(store), second);
    assert.equal(dispatch(store), true);
    assert.equal(getGoal(store.db, id).state, "completed");
    assert.equal(store.db.prepare("SELECT count(*) n FROM visible").get().n, 2);
    assert.equal(effects(next), 2);
  } finally {
    now.close();
  }
});
test("V01 refuses uncheckpointed Pi and missing historical artifact", async (t) => {
  const { config, to, id, event, pin, card, open } = await setup(t);
  const p = open(),
    s = p.control;
  try {
    s.write(() =>
      s.approvals.decision(card.id, {
        action: "approve",
        key: "history",
        digest: card.digest,
        revision: card.revision,
      }),
    );
    assert.equal(await run(s), event);
    assert.equal(dispatch(s), true);
  } finally {
    p.close();
  }
  const path = join(config.dir, `artifact-${card.target}.enc`);
  const safe = join(fixture(t).config.dir, "held");
  renameSync(path, safe);
  await assert.rejects(migrateDelivery(config, pin, "seal", to, id));
  renameSync(safe, path);
  const step = join(
    config.dir,
    readdirSync(config.dir).find((f) => f.endsWith(event)),
  );
  writeFileSync(`${step}-wal`, "pending");
  await assert.rejects(migrateDelivery(config, pin, "seal", to, id));
  assert.deepEqual(readdirSync(to), []);
  assert.equal(effects(config.dir), 1);
});
test("T02 CLI confirms each step, verifies backup and resolves lost response", async (t) => {
  const { config, pin, to, id, card, event, open, denied } = await setup(t);
  const env = {
    EVERDOT_TOKEN: config.token,
    EVERDOT_DATA: config.dir,
    EVERDOT_KEYS: JSON.stringify(config.keys),
    EVERDOT_HOST: config.host,
    EVERDOT_PIN: pin,
    EVERDOT_MIGRATION_ID: id,
    EVERDOT_TARGET: to,
    EVERDOT_BACKUP: config.backup,
  };
  function cli(action, fail = false, confirmation = `--confirm-${action}=${id}`, change = {}) {
    const args = ["dist/apps/server/src/offline.js", action];
    if (action !== "status") args.push(confirmation);
    const result = spawnSync(process.execPath, args, {
      env: { ...env, ...change },
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(result.status, fail ? 1 : 0, result.stderr);
    if (fail) {
      assert.equal(result.stdout, "");
      return;
    }
    return JSON.parse(result.stdout);
  }
  cli("seal", true, "--confirm-seal=another");
  assert.equal(cli("seal").phase, "sealed");
  denied(config.backup);
  assert.deepEqual(readdirSync(config.dir).sort(), readdirSync(config.backup).sort());
  for (const f of readdirSync(config.dir))
    assert.deepEqual(readFileSync(join(config.dir, f)), readFileSync(join(config.backup, f)));
  assert.equal(cli("prepare").phase, "prepared");
  cli("activate", true, `--confirm-prepare=${id}`);
  cli("activate", true, undefined, { EVERDOT_BACKUP: fixture(t).config.dir });
  assert.equal(cli("status").phase, "prepared");
  cli("activate");
  cli("abort", true);
  cli("status", true, undefined, { EVERDOT_MIGRATION_ID: randomUUID() });
  const status = cli("status");
  assert.equal(status.destination, "target");
  denied(to, pin);
  denied(config.dir);
  denied(config.backup, status.pin);
  const next = open(to, status.pin),
    s = next.control;
  try {
    assert.deepEqual(s.approvals.byEvent(event), card);
    assert.equal(dispatch(s), false);
    assert.equal(consumer(s).claim(), null);
    s.write(() =>
      s.approvals.decision(card.id, {
        action: "approve",
        key: "cli",
        digest: card.digest,
        revision: card.revision,
      }),
    );
    assert.equal(await run(s), event);
    assert.equal(dispatch(s), true);
    assert.equal(effects(to), 1);
    assert.equal(effects(config.backup) + effects(config.dir), 0);
  } finally {
    next.close();
  }
});
for (const stage of ["seal", "prepare", "activate", "switching"]) {
  test(`V01 CR02 expiry at ${stage} survives process restart and clock rollback`, async (t) => {
    const { config, card, to, transfer, denied } = await setup(t);
    if (stage !== "seal") await transfer("seal");
    if (stage === "activate" || stage === "switching") await transfer("prepare");
    const valid = Date.now() + 1000;
    assert.ok(valid < card.expires);
    const action = stage === "switching" ? "activate" : stage;
    await transfer(action, undefined, true, card.expires, stage === "switching");
    for (let n = 0; n < 2; n++) {
      await transfer(action, undefined, true, valid);
      denied(config.dir);
      if (stage !== "seal") denied(to);
      assert.equal(effects(config.dir) + effects(to), 0);
    }
    if (stage !== "seal")
      assert.equal((await transfer("abort", undefined, false, card.expires + 1)).phase, "active");
  });
}
