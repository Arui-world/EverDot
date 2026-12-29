import test from "node:test";
import assert from "node:assert/strict";
import { renameSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./fixture.mjs";
import { keys } from "./private.mjs";
import { openControl, openBrowserControl } from "../../dist/apps/server/src/control.js";
import {
  parseBrowserGoal,
  plan,
  allowance,
  recovery,
} from "../../dist/packages/core/src/browser.js";
import { parseGoal } from "../../dist/packages/core/src/goal.js";
import { command, tick } from "../../dist/packages/worker/src/goals.js";

const read = {
  key: "read",
  objective: "查询合成活动",
  activityId: "garden",
  result: "browser_read",
};
const register = {
  ...read,
  key: "enrol",
  result: "browser_register",
  alias: "guest",
  slot: "am",
  intervalMs: 1000,
};
const parse = (v) => parseBrowserGoal(JSON.stringify(v));

test("AC01.1 browser scope rejects unapproved fields and cannot enter either legacy mode", () => {
  assert.equal(parse(read).count, 1);
  assert.equal(parse(register).count, 2);
  assert.equal(parse(register).maxRuns, 10);
  for (const extra of [
    { alias: "guest" },
    { slot: "am" },
    { intervalMs: 1 },
    { count: 1 },
    { text: "x" },
    { url: "x" },
    { activityId: "other" },
    { model: "external" },
    { path: "x" },
    { target: "x" },
    { authority: 1 },
    { firstDueAt: null },
    { confirmBetween: false },
    { maxCostMicroCny: -1 },
    { result: "record" },
  ])
    assert.equal(parse({ ...read, ...extra }), null, JSON.stringify(extra));
  for (const extra of [
    { intervalMs: 0 },
    { maxRuns: 1 },
    { alias: "other" },
    { slot: "noon" },
    { slot: undefined },
    { alias: undefined },
    { intervalMs: 1e18 },
    { result: "private_text" },
  ])
    assert.equal(parse({ ...register, ...extra }), null);
  assert.equal(parseBrowserGoal(JSON.stringify(read).replace("{", '{"key":"bad",')), null);
  for (const v of [read, register])
    for (const mode of [true, false]) assert.equal(parseGoal(JSON.stringify(v), mode), null);
});

test("AC03.3 browser plan and limits include the last legal unit", () => {
  assert.deepEqual(plan(parse(read), 1), [
    "list",
    "read-list",
    "detail",
    "read-detail",
    "download",
    "capture",
  ]);
  assert.deepEqual(plan(parse(register), 1), plan(parse(read), 1));
  assert.deepEqual(plan(parse(register), 2).slice(6), ["alias", "slot", "submit"]);
  assert.throws(() => plan(parse(read), 2));
  for (const [kind, n] of [
    ["model", 12],
    ["dispatch", 24],
    ["bytes", 8388608],
  ]) {
    assert.equal(allowance(kind, n - 1, 1), true);
    for (const used of [n, NaN, -1, 1.5, Number.MAX_SAFE_INTEGER])
      assert.equal(allowance(kind, used, 1), false);
  }
});
test("AC03.1 a held request needs positive disposal proof and C3 can never be reissued", () => {
  const ready = {
    claim: "ready",
    isolated: true,
    disposed: true,
    active: true,
    receipt: "missing",
  };
  assert.equal(recovery(ready), "resume");
  for (const change of [
    { isolated: false },
    { disposed: false },
    { claim: "ambiguous" },
    { active: false },
    { receipt: "confirmed" },
  ])
    assert.equal(recovery({ ...ready, ...change }), "freeze");
  for (const receipt of ["missing", "conflict", "confirmed", "not_applied"]) {
    assert.equal(
      recovery({ ...ready, claim: "claimed", active: false, receipt }),
      receipt === "missing" || receipt === "conflict" ? "lookup" : receipt,
    );
  }
});
function setup(t) {
  const { config, connections } = fixture(t);
  config.keys = keys();
  const open = (init = false) => {
    const s = openBrowserControl(config, init);
    connections.add(s.db);
    return s;
  };
  return { config, open };
}
test("AC01.1 original browser instance persists a single keyed Goal, timer and stable event", (t) => {
  const { config, open } = setup(t);
  const first = open(true),
    a = command(first, parse(register), undefined, 100);
  assert.equal(a.status, 202);
  const second = open();
  assert.equal(command(second, parse(register), undefined, 100).id, a.id);
  assert.equal(command(second, parse({ ...register, slot: "pm" }), undefined, 100).status, 409);
  assert.equal(
    command(
      first,
      parseGoal(JSON.stringify({ key: "test", objective: "a", result: "record", count: 1 }), true),
    ).status,
    400,
  );
  assert.equal(tick(first, 100), 1);
  assert.equal(tick(second, 100), 0);
  assert.equal(second.db.prepare("SELECT count(*) n FROM event").get().n, 1);
  assert.equal(second.approvals.browser, true);
  assert.equal(second.accept({ key: "other", text: "/save a" }), null);
  assert.throws(() => openControl(config));
  assert.throws(() => openControl({ ...config, keys: undefined }));
  assert.throws(() => open(true));
  first.db.close();
  second.db.close();
  assert.equal(open().session, first.session);
});
test("AC03.4 legacy and uninitialised roots cannot become a browser instance", (t) => {
  const { config, open } = setup(t);
  assert.throws(() => open());
  const old = openControl(config);
  assert.equal(command(old, parse(read)).status, 400);
  old.db.close();
  assert.throws(() => open(true));
  assert.throws(() => open());
  const again = openControl(config);
  assert.equal(again.db.prepare("PRAGMA user_version").get().user_version, 7);
  again.db.close();
});
test("AC03.4 loss, replacement or wrong credentials stop reopening without creating a new store", (t) => {
  const { config, open } = setup(t);
  const store = open(true);
  store.db.close();
  assert.throws(() => openBrowserControl({ ...config, keys: keys() }, false));
  assert.throws(() => openBrowserControl({ ...config, dot: "other" }, false));
  const file = join(config.dir, "control.db");
  renameSync(file, `${file}.original`);
  assert.throws(() => open());
  assert.throws(() => openControl({ ...config, keys: undefined }));
  assert.equal(existsSync(file), false);
  writeFileSync(file, "");
  assert.throws(() => open());
});
