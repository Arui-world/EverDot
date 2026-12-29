import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture } from "./fixture.mjs";
import { keys } from "./private.mjs";
import { openBrowserControl } from "../../dist/apps/server/src/control.js";
import { parseBrowserGoal } from "../../dist/packages/core/src/browser.js";
import { hash } from "../../dist/packages/evidence/src/vault.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { command, tick } from "../../dist/packages/worker/src/goals.js";
import { acquireWriter } from "../../dist/packages/worker/src/writer.js";
import { recoverRequests } from "../../dist/packages/worker/src/goal-billing.js";
import {
  authorizeFixture,
  meteredFixture,
  balance,
  lateUsage,
} from "../../dist/packages/runtime/src/evaluation.js";
const fields = { target: "garden", page: "", result: "", history: [] };
function setup(t, count = 1, limit = 5000) {
  let release;
  t.after(() => release?.());
  const { config, connections } = fixture(t);
  config.keys = keys();
  const open = (init) => {
    const s = openBrowserControl(config, init);
    connections.add(s.db);
    return s;
  };
  const s = open(true),
    peer = open(false);
  const samples = ["a", "b"].map((key) => {
    const spec = parseBrowserGoal(
      JSON.stringify({
        result: "browser_read",
        objective: "sample",
        key,
        activityId: "garden",
        maxCostMicroCny: 1500,
      }),
    );
    const { id } = command(s, spec);
    return { goal: id, count: 3, fields };
  });
  assert.equal(tick(s), 2);
  const g = {
    id: "evaluation",
    instance: s.browser.instance,
    approver: "fixture",
    version: 1,
    expires: Date.now() + 60000,
    count,
    limit,
    rate: 1000,
    maxInput: 1000,
    maxOutput: 500,
    samples,
  };
  authorizeFixture(s, g);
  function claim(store) {
    const w = consumer(store),
      job = w.claim(),
      writer = acquireWriter(store, w, job);
    release = writer.release;
    return {
      job,
      writer,
      finish() {
        assert.ok(w.settle(job, "failed", "fixture", writer.check));
        writer.release();
        release = undefined;
      },
    };
  }
  const replies = [];
  const receive = (wire) => {
    const [head, token, target, page, result, history] = JSON.parse(wire);
    assert.equal(head.endpoint, "https://meter.invalid/v1");
    assert.equal(head.method, "POST");
    assert.deepEqual({ target, page: page[1], result, history }, fields);
    assert.equal(page[0], "untrusted");
    const value = {
      token,
      provider: randomUUID(),
      input: wire.length,
      output: 17,
      digest: hash(wire.toString("base64")),
    };
    replies.push(value);
    return value;
  };
  const a = claim(s);
  const send = (fn = receive, checkpoint, f = fields, serialize) =>
    meteredFixture(s, a.job, a.writer, 1, f, fn, checkpoint, serialize);
  return { s, peer, open, g, a, claim, receive, replies, send };
}
for (const [count, limit] of [
  [1, 5000],
  [5, 1500],
])
  test(`AC03.3 single spend across goals, bound ${count}/${limit}`, (t) => {
    const { s, peer, open, g, a, claim, send, receive, replies } = setup(t, count, limit);
    send();
    a.finish();
    const b = claim(peer);
    assert.throws(() => meteredFixture(peer, b.job, b.writer, 1, fields, receive));
    assert.equal(replies.length, 1);
    assert.equal(balance(s).amount, replies[0].input + 17);
    assert.equal(balance(open(false)).requests, 1);
    authorizeFixture(s, { ...g, version: 2 });
    assert.throws(() => meteredFixture(peer, b.job, b.writer, 1, fields, receive));
    assert.throws(() => meteredFixture(peer, b.job, b.writer, 2, fields, receive));
    assert.equal(replies.length, 1);
  });
test("AC03.4 compare target, page, result, history and final bytes before handoff", (t) => {
  const { s, send, replies } = setup(t);
  for (const key of Object.keys(fields))
    assert.throws(() => send(undefined, undefined, { ...fields, [key]: "unexpected" }));
  assert.throws(() =>
    send(undefined, undefined, fields, (wire) => Buffer.concat([wire, Buffer.from(" ")])),
  );
  assert.equal(replies.length, 0);
  assert.equal(balance(s).amount, 0);
});
for (const point of ["reserved", "armed", "received"])
  test(`AC03.3 stop batch at ${point}`, (t) => {
    const { s, send, replies, peer } = setup(t);
    const run = () =>
      send(undefined, (p) => {
        if (p === point) peer.write(() => peer.db.exec("UPDATE browser_grant SET stopped=1"));
      });
    const expected = Number(point === "received");
    if (expected) run();
    else assert.throws(run);
    assert.equal(replies.length, expected);
    assert.equal(balance(s).requests, expected);
    assert.equal(s.db.prepare("SELECT sum(reserved) n FROM goal").get().n, 0);
  });
for (const lost of [true, false])
  test(`AC03.3 late usage and conflict with lost confirmation ${lost}`, (t) => {
    const { s, send, peer, a, replies, receive } = setup(t);
    assert.throws(() =>
      send((wire) => {
        receive(wire);
        if (lost) throw Error("lost");
        return null;
      }),
    );
    assert.equal(
      s.write(() => recoverRequests(s, a.job.id)),
      false,
    );
    assert.throws(() => send());
    assert.equal(replies.length, 1);
    assert.equal(balance(peer).amount, 1500);
    assert.equal(
      peer.db.prepare("SELECT reserved FROM goal WHERE id=?").get(a.job.goal.id).reserved,
      1500,
    );
    const { request } = peer.db.prepare("SELECT request FROM browser_meter").get();
    const receipt = replies[0];
    assert.throws(() => lateUsage(peer, request, { ...receipt, output: 501 }));
    assert.equal(balance(s).amount, 1500);
    lateUsage(peer, request, receipt);
    lateUsage(s, request, receipt);
    assert.throws(() => lateUsage(peer, request, { ...receipt, provider: randomUUID() }));
    const { used, reserved } = s.db
      .prepare("SELECT used,reserved FROM goal WHERE id=?")
      .get(a.job.goal.id);
    assert.equal(used, receipt.input + 17);
    assert.equal(reserved, 0);
    assert.equal(balance(s).amount, used);
    assert.equal(balance(s).requests, 1);
  });
test("AC03.3 last generation settles and no thirteenth handoff reaches the receiver", async (t) => {
  const { localRequest } = await import("../../dist/packages/runtime/src/goal-model.js");
  const { s, a } = setup(t);
  const admitted = [];
  function send(n) {
    return localRequest(s, a.job, a.writer, hash(`gen-${n}`), 0, () => {
      admitted.push(n);
      return { receipt: `ok-${n}`, cost: 0 };
    });
  }
  for (let n = 1; n <= 12; n++) assert.equal(send(n), `ok-${n}`);
  assert.throws(() => send(13));
  assert.equal(admitted.length, 12);
  assert.equal(
    s.db.prepare("SELECT count(*) n FROM goal_request WHERE state='settled'").get().n,
    12,
  );
});
