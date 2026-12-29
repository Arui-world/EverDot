import test from "node:test";
import assert from "node:assert/strict";
import { note, setup } from "./memory.mjs";
test("AC01.1 P5 authorized version and independent session receipt", async (t) => {
  const s = setup(t);
  const n = await s.apply("workspace", note("one"));
  s.restart();
  const hit = await s.goal("g", `${"x".repeat(300)}周报`);
  assert.equal(hit.hit.id, n.id);
  assert.match(s.blocks[0], /周报结果/);
  assert.equal((await s.http("/messages")).length, 1);
  assert.equal((await s.http("/memory/workspace/search", { query: "周报" }))[0].id, n.id);
});

import { openControl, openMemoryControl } from "../../dist/apps/server/src/control.js";
import {
  assemble,
  measure,
  render,
  heading,
  fitsRules,
} from "../../dist/packages/core/src/memory.js";
import { search } from "../../dist/packages/memory/src/search.js";
const operation = (action, id, key = action) => ({
  action,
  key,
  id,
  expectedRevision: 1,
  reason: "fixture",
});
const domain = "/memory/personal",
  workspace = "/memory/workspace";
test("AC01.2 P5 personal scope, separate approvals and immediate revocation", async (t) => {
  const s = setup(t);
  const cmd = note("same", "周报 privateSentinel");
  const p = await s.propose("personal", cmd);
  await s.http(`${workspace}/changes/${p.event}`, null, 404);
  await s.http(`${workspace}/approvals/${p.card.id}`, null, 404);
  await s.http(
    `${workspace}/approvals/${p.card.id}/decisions`,
    { key: "d", revision: 1, action: "approve", digest: p.card.digest },
    404,
  );
  for (const url of [
    `/messages/${p.event}`,
    `/messages/${p.event}/approvals`,
    `/approvals/${p.card.id}`,
    `/evidence/${p.card.id}`,
  ])
    await s.http(url, null, 404);
  assert.deepEqual(await s.http("/messages"), []);
  await p.decide();
  await s.run();
  assert.equal((await s.http(p.path)).details, undefined);
  const other = await s.apply("workspace", note("same", "公开"));
  assert.notEqual(p.event, other.event);
  assert.equal((await s.http(`${domain}/changes`, cmd)).event, p.event);
  await s.http(`${domain}/changes`, { ...cmd, text: "different" }, 409);
  await s.http(`${workspace}/notes/${p.id}`, null, 404);
  const find = () => s.http(`${workspace}/search`, { query: "周报" });
  assert.deepEqual(await find(), []);
  const grant = await s.apply("personal", {
    ...operation("grant", p.id),
    purpose: "inject",
    expires: Date.now() + 60000,
  });
  assert.deepEqual(await find(), []);
  assert.equal((await s.goal("before")).hit.id, p.id);
  const revoke = { key: "remove", expectedRevision: 1 };
  for (let i = 0; i < 2; i++) await s.http(`${domain}/grants/${grant.event}/revoke`, revoke);
  s.restart();
  assert.equal((await s.goal("after")).hit, null);
  assert.equal(s.blocks.at(-1), "");
  assert.doesNotMatch(JSON.stringify(await s.http("/messages")), /privateSentinel/);
  const display = await s.apply("personal", {
    ...operation("grant", p.id, "display"),
    purpose: "display",
    expires: Date.now() + 60000,
  });
  assert.equal((await find())[0].source, undefined);
  assert.equal((await s.goal("display")).hit, null);
  await s.http(`${workspace}/changes`, operation("forget", p.id), 409);
  assert.ok(display.event);
});
test("AC01.3 P5 persistent time and preserved chat after forgetting", async (t) => {
  const s = setup(t);
  const message = await s.http("/messages", { key: "chat", text: "周报" }, 202);
  await s.run();
  const now = Date.now(),
    expires = now + 30000;
  const n = await s.apply("workspace", { ...note("source"), source: message.id, expires });
  const path = `${workspace}/notes/${n.id}`;
  t.mock.method(Date, "now", () => expires - 1);
  await s.http(path);
  Date.now.mock.mockImplementation(() => expires);
  await s.http(path, null, 404);
  assert.equal(s.control.memory.stamp().observed, expires);
  Date.now.mock.mockImplementation(() => expires - 1);
  s.restart();
  await s.http(path, null, 503);
  Date.now.mock.mockImplementation(() => expires + 1);
  await s.http(path, null, 404);
  const f = await s.propose("workspace", operation("forget", n.id));
  await f.decide();
  await s.run();
  assert.equal(s.control.db.prepare("SELECT forgotten FROM memory_head").get().forgotten, 1);
  assert.equal((await s.http(`/messages/${message.id}`)).input, "周报");
});
test("AC01.4 P5 denial, replay and modified approval", async (t) => {
  const s = setup(t);
  const p = await s.propose("workspace", note("candidate"));
  await s.http(
    `${p.path}/decisions`,
    { key: "bad", action: "approve", revision: 1, digest: "0".repeat(64) },
    409,
  );
  await p.decide("deny");
  await s.run();
  await p.decide("approve", 409);
  assert.equal(s.control.db.prepare("SELECT count(*) n FROM memory_effect").get().n, 0);
});
test("AC02.1 P5 revision conflicts and independent sources", async (t) => {
  const s = setup(t),
    p = await s.apply("workspace", note("primary"));
  const revision = { ...note("edit"), ...operation("revise", p.id), text: "修正" };
  const second = s.connect();
  await s.apply("workspace", revision);
  assert.equal(
    second.control.write(() =>
      second.control.memory.submit("workspace", { ...revision, key: "another" }),
    ),
    null,
  );
  await s.http(`${workspace}/changes`, operation("forget", p.id), 409);
  assert.equal((await s.http(`${workspace}/notes/${p.id}`)).history.length, 2);
  await s.apply("workspace", note("another"));
  assert.equal((await s.http(`${workspace}/topics/${p.id}`)).length, 2);
});
test("AC02.2 P5 complete block byte and line limits, distinct rule limits", () => {
  const part = (id, text) => ({ id, text, revision: 1 });
  for (const lines of [199, 200, 201])
    for (const bytes of [24999, 25000, 25001]) {
      const a = part("a", `甲🚀${"x".repeat(13000)}`),
        b = part("b", "");
      const prefix = heading + render(a) + render(b);
      const gaps = lines - prefix.split("\n").length + 1;
      b.text = "\n".repeat(gaps) + "y".repeat(bytes - Buffer.byteLength(prefix) - gaps);
      const full = heading + render(a) + render(b);
      assert.equal(Buffer.byteLength(full), bytes);
      assert.equal(full.split("\n").length - 1, lines);
      const result = assemble([], [a, b, part("c", "小")]);
      assert.equal(result.selected[1]?.id, lines <= 200 && bytes <= 25000 ? "b" : "c");
      assert.ok(result.bytes <= 25000 && result.lines <= 200);
    }
  assert.deepEqual(measure("甲\n\n乙\n"), { lines: 3, bytes: 9 });
  assert.equal(render(part("a", "x\r\ny\rz")).includes("\r"), false);
  for (const n of [19, 20, 21])
    assert.equal(fitsRules(Array.from({ length: n }, (_, i) => part(String(i), "a"))), n <= 20);
  for (const n of [199, 200, 201]) {
    assert.equal(fitsRules([part("a", "🚀".repeat(n))]), n <= 200);
    const set = [part("b", `${"\n".repeat(n - 5)}x`), part("c", "y")];
    assert.equal((heading + set.map(render).join("")).split("\n").length - 1, n);
    assert.equal(fitsRules(set), n <= 200);
  }
  for (const total of [1999, 2000, 2001])
    assert.equal(
      fitsRules(
        Array.from({ length: 20 }, (_, i) =>
          part(String(i), "a".repeat(i === 0 ? total - 1900 : 100)),
        ),
      ),
      total <= 2000,
    );
});
test("AC02.3 P5 two settled runs, demotion, withdrawal and no return via search", async (t) => {
  const s = setup(t);
  const p = await s.apply("workspace", note("rule"));
  const cmd = {
    ...operation("promote", p.id),
    verified: true,
    text: "周报",
    expires: Date.now() + 90000,
    rules: 0,
  };
  await s.http(`${workspace}/changes`, cmd, 409);
  await s.goal("1");
  await s.goal("2");
  await s.apply("workspace", cmd);
  assert.equal((await s.goal("3")).hit.path, "rule");
  const event = s.control.db
    .prepare("SELECT event FROM memory_use ORDER BY rowid DESC LIMIT 1")
    .get().event;
  await s.apply("workspace", { ...operation("demote", p.id), retain: true, rules: 1 });
  assert.equal((await s.goal("4")).hit.path, "search");
  await s.apply("workspace", { ...cmd, key: "again", rules: 2 });
  const prior = await s.http(`/memory/uses/${event}`);
  assert.deepEqual(prior.hit, { historical: true });
  assert.deepEqual(prior.selected, [{ historical: true }]);
  await s.apply("workspace", { ...operation("withdraw", p.id), rules: 3 });
  s.restart();
  assert.equal((await s.goal("5")).hit, null);
  assert.equal(s.blocks.at(-1), "");
});
test("AC03.2 P5 dedicated mode, query length, isolation and non-upgrade", async (t) => {
  const s = setup(t);
  assert.throws(() => openControl(s.config));
  assert.throws(() => openMemoryControl(s.config, true));
  await s.http(
    "/goals",
    { key: "bad", count: 1, objective: "x", result: "private_text", text: "x" },
    400,
  );
  for (const n of [255, 256, 257])
    await s.http(`${workspace}/search`, { query: "x".repeat(n) }, n > 256 ? 400 : 200);
  const docs = [{ text: "尾", id: "a", observed: 1 }];
  for (const n of [256, 257, 16383, 16384])
    assert.deepEqual(search(docs, `${"x".repeat(n - 3)}尾`, 5), docs);
  await s.http(
    "/goals",
    { key: "bad", count: 1, objective: "x".repeat(16385), result: "memory" },
    400,
  );
});

import { fork } from "node:child_process";
import { once } from "node:events";
import { dispatch } from "../../dist/packages/worker/src/outbox.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { tick } from "../../dist/packages/worker/src/goals.js";
async function child(config, params) {
  const proc = fork(new URL("./memory-child.mjs", import.meta.url));
  const exit = once(proc, "exit");
  try {
    const msg = once(proc, "message");
    proc.send({ config, ...params });
    return await Promise.race([
      msg.then(([v]) => v),
      exit.then(() => {
        throw Error("child failed");
      }),
    ]);
  } finally {
    proc.kill("SIGKILL");
    await exit;
  }
}
for (const point of ["memory_claim", "memory_effect", "memory_committed", "outbox", "delivery"]) {
  test(`AC01.4 P5 crash at ${point}`, async (t) => {
    const s = setup(t);
    const p = await s.propose("workspace", note(point));
    await p.decide();
    assert.equal(await child(s.config, { point }), point);
    s.restart();
    const { db } = s.control;
    const count = (table) => db.prepare(`SELECT count(*) n FROM ${table}`).get().n;
    assert.equal(count("memory_effect"), ["memory_claim", "memory_effect"].includes(point) ? 0 : 1);
    if (["delivery", "outbox"].includes(point)) assert.ok(dispatch(s.control));
    else {
      db.exec("UPDATE inbox SET expires=0");
      await s.run();
    }
    for (const name of ["memory_revision", "memory_effect", "outbox", "visible"])
      assert.equal(count(name), 1, name);
    assert.equal(dispatch(s.control), false);
  });
}
test("AC02.1 P5 two processes competing to forget", async (t) => {
  const s = setup(t);
  const n = await s.apply("workspace", note("concurrent"));
  const results = await Promise.all(
    ["first", "second"].map((key) => child(s.config, { cmd: operation("forget", n.id, key) })),
  );
  assert.deepEqual(results.sort(), [false, true]);
  await s.http(`${workspace}/notes/${n.id}`, null, 404);
});
test("AC01.3 P5 revocation between selection and synchronous admission", async (t) => {
  const s = setup(t);
  const n = await s.apply("personal", note("one"));
  const g = await s.apply("personal", {
    ...operation("grant", n.id),
    purpose: "both",
    expires: Date.now() + 90000,
  });
  await s.http("/goals", { key: "race", objective: "周报", result: "memory", count: 1 }, 202);
  const other = s.connect().control;
  const store = s.control;
  tick(store);
  const w = consumer(store),
    job = w.claim();
  let fired = false,
    received = 0;
  await execute(store, w, job, {
    publish: () => assert.fail(),
    checkpoint: (point) => {
      if (point !== "armed" || fired) return;
      fired = true;
      assert.ok(
        other.write(() =>
          other.memory.submit("personal", { ...operation("revoke", g.event), reason: "revoke" }),
        ),
      );
    },
    memoryInput: () => received++,
  });
  assert.equal(fired, true);
  assert.equal(received, 0);
  assert.equal(store.db.prepare("SELECT count(*) n FROM memory_use").get().n, 0);
});

test("AC01.1 P5 cross-period confirmation and traceable sources", async (t) => {
  const s = setup(t);
  const { id } = await s.http(
    "/goals",
    {
      key: "periods",
      objective: "周报",
      result: "memory",
      count: 2,
      intervalMs: 1,
      confirmBetween: true,
    },
    202,
  );
  const first = await s.run();
  const state = await s.http(`/goals/${id}`);
  assert.equal(state.state, "waiting_input");
  const p = await s.apply("workspace", { ...note("period"), source: first });
  await s.http(
    `/goals/${id}/actions`,
    {
      action: "confirm",
      key: "yes",
      revision: state.revision,
      ordinal: 1,
      digest: state.steps[0].digest,
      todo: state.todo,
    },
    202,
  );
  s.restart();
  const second = await s.run();
  const steps = s.control.db.prepare("SELECT event,fileId FROM goal_step ORDER BY ordinal").all();
  assert.notEqual(steps[0].fileId, steps[1].fileId);
  assert.equal((await s.http(`/memory/uses/${first}`)).hit, null);
  assert.equal((await s.http(`/memory/uses/${second}`)).hit.id, p.id);
  assert.equal((await s.http(`${workspace}/notes/${p.id}`)).source, first);
  assert.equal((await s.http(`/goals/${id}`)).delivery, "delivered");
});
test("AC02.3 P5 rollback replaces a live source and rule expiry survives clock rollback", async (t) => {
  const s = setup(t);
  const a = await s.apply("workspace", note("a", "alpha"));
  const b = await s.apply("workspace", note("b", "bravo"));
  for (const term of ["alpha", "bravo"]) for (let i = 0; i < 2; i++) await s.goal(term + i, term);
  const expires = Date.now() + 120000;
  const promote = (n, text, rules) => ({
    ...operation("promote", n.id, `${text}rule`),
    rules,
    expires,
    verified: true,
    text,
  });
  const first = await s.apply("workspace", promote(a, "alpha", 0));
  await s.apply("workspace", { ...operation("demote", a.id), rules: 1, retain: true });
  const active = await s.apply("workspace", promote(b, "bravo", 2));
  await s.apply("workspace", {
    ...promote(a, "alpha", 3),
    action: "rollback",
    key: "roll",
    previous: first.event,
    replace: active.event,
  });
  s.restart();
  assert.equal((await s.goal("after", "bravo")).hit, null);
  assert.doesNotMatch(s.blocks.at(-1), /bravo/);
  assert.equal((await s.goal("kept", "alpha")).hit.path, "rule");
  t.mock.method(Date, "now", () => expires);
  assert.equal((await s.http(`${workspace}/notes/${a.id}`)).status, "expired");
  Date.now.mock.mockImplementation(() => expires - 1);
  await s.http("/messages", null, 503);
  Date.now.mock.mockImplementation(() => expires + 1);
  assert.equal((await s.goal("expired", "alpha")).hit, null);
  assert.equal(s.blocks.at(-1), "");
});
test("AC01.2 P5 owner audit, second instance, old authority and stale revision", async (t) => {
  const s = setup(t),
    other = setup(t);
  const p = await s.apply("personal", note("hidden", "SentinelABC"));
  await other.http(`${domain}/notes/${p.id}`, null, 404);
  const auditToken = "a".repeat(64);
  s.config.auditor = {
    token: auditToken,
    expires: Date.now() + 60000,
    content: true,
    session: s.control.session,
  };
  const audit = s.connect();
  const id = s.control.approvals.byEvent(p.event).origin;
  const res = await audit.app.request(`/audit/runs/${id}`, {
    headers: { authorization: `Bearer ${auditToken}` },
  });
  assert.equal(res.status, 200);
  assert.doesNotMatch(await res.text(), /SentinelABC|digest|bytes|topic|source/);
  s.control.db.exec("UPDATE binding SET enabled=0; UPDATE binding SET enabled=1");
  await s.http(`${domain}/notes/${p.id}`, null, 404);
  await s.http(p.path, null, 404);
  assert.deepEqual(await s.http(`${domain}/search`, { query: "SentinelABC" }), []);
});
test("AC02.2 P5 real admission at both limits and oversize skip", async (t) => {
  const s = setup(t);
  const a = `zeta ${"x".repeat(13000)}`;
  await s.apply("workspace", { ...note("a", a), observed: 3 });
  const prefix = `${heading}[00000000-0000-0000-0000-000000000000@1]\n${a}\n[00000000-0000-0000-0000-000000000000@1]\nzeta \n`;
  const lines = 200 - prefix.split("\n").length + 1;
  const b = `zeta ${"\n".repeat(lines)}${"y".repeat(25000 - lines - Buffer.byteLength(prefix))}`;
  const second = await s.apply("workspace", { ...note("b", b), observed: 2 });
  const small = await s.apply("workspace", note("short", "zeta short"));
  await s.goal("limit", "zeta");
  const block = s.blocks.at(-1);
  assert.equal(Buffer.byteLength(block), 25000);
  assert.equal(block.split("\n").length - 1, 200);
  await s.apply("workspace", {
    ...note("b2", `${b}y`),
    ...operation("revise", second.id),
    observed: 2,
  });
  const used = await s.goal("over", "zeta");
  assert.equal(used.omitted, 1);
  assert.equal(used.selected.at(-1).id, small.id);
  assert(!s.blocks.at(-1).includes(second.id));
});
