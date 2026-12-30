import childProcess from "node:child_process";
import { join } from "node:path";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { teamApi } from "../../dist/apps/server/src/team-web.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture.mjs";
import { keys } from "./private.mjs";
import { openTeam } from "../../dist/apps/server/src/team.js";
import { command } from "../../dist/packages/core/src/collaboration.js";
import { withSessionLock } from "../../dist/packages/worker/src/writer.js";
import { randomUUID } from "node:crypto";
function setup(t) {
  const { config, connections } = fixture(t);
  config.keys = keys();
  const team = openTeam(config, true);
  connections.add(team.db);
  const peer = openTeam(config);
  connections.add(peer.db);
  const issue = (data) =>
    team.change({ ...data, key: randomUUID(), version: team.read().version }).id;
  const dot = () => issue({ action: "createDot", name: "same", role: "check" });
  const a = dot(),
    b = dot(),
    room = issue({ action: "createGroup", name: "group" });
  const member = (action, dot) => issue({ action, id: room, dot });
  member("join", a);
  member("join", b);
  const change = (value, owner = team) =>
    owner.work.change(command(JSON.stringify({ key: randomUUID(), ...value })));
  const send = (text, target = room, actor = a) =>
    change({ action: "send", room: target, actor, text, version: team.read().version, cap: 2 }).id;
  const view = (actor = a) => team.work.show(room, actor);
  return { team, peer, a, b, room, change, send, view, member, config, connections };
}
test("AC01.4 V1 real private and group input, pause and fresh publication after rejoin", async (t) => {
  const { team, peer, a, b, change, send, view, member } = setup(t);
  send("private", a);
  await team.work.run();
  const goal = send("original secret");
  const running = team.work.run();
  const act = (action) => change({ action, goal, version: view().goals[0].version }, peer);
  act("pause");
  await assert.rejects(running);
  act("resume");
  await team.work.run();
  const first = view().records[0].id;
  assert.equal(view().records.length, 2);
  assert.doesNotMatch(JSON.stringify(view(b)), /private|judgment/);
  member("remove", b);
  assert.throws(() => view(b));
  member("join", b);
  assert.deepEqual(view(b).records, []);
  const next = send("fresh");
  await team.work.run();
  change({
    action: "publish",
    goal: next,
    source: first,
    text: "original",
    version: view().goals[0].version,
  });
  assert.match(JSON.stringify(view(b)), /original/);
  assert.doesNotMatch(JSON.stringify(view(b)), /secret|private/);
  assert.match(JSON.stringify(team.work.show(a, a)), /private/);
  assert.equal(team.db.prepare("SELECT count(*) n FROM request WHERE status='settled'").get().n, 3);
});
async function enable(team, actor, transport = "http") {
  const c = team.work.capability;
  for (const action of ["consent", "confirm"])
    await c.update(actor, transport, action, c.card(actor, transport));
}
test("AC01.5 invited identity has group-only read authority, no old membership", async (t) => {
  const { team, room, a, view, change } = setup(t);
  const guest = { id: room, subject: "guest", platform: "telegram", tenant: "test" };
  const manage = (action) =>
    team.change({ ...guest, action, key: randomUUID(), version: team.read().version });
  manage("inviteGuest");
  const im = team.work.channel((m) => m);
  const binding = {
    platform: "telegram",
    kind: "group",
    tenant: "test",
    bot: "bot",
    chat: "room",
    workspace: room,
    sender: "owner",
    actor: a,
    audience: "verified",
    boundary: { earliest: 1, latest: 2 },
  };
  const epoch = im.bind(binding, 3);
  const message = {
    ...binding,
    sender: "guest",
    message: "1",
    event: "1",
    thread: "thread",
    mentions: ["bot"],
    time: { earliest: 3, latest: 4 },
    text: "check",
  };
  const goal = im.receive(message);
  await team.work.run();
  const state = view().goals[0];
  assert.equal(state.cap, 0);
  assert.throws(() =>
    change({ goal, version: state.version, action: "propose", tool: "reply", text: "unapproved" }),
  );
  manage("removeGuest");
  manage("inviteGuest");
  assert.throws(() => im.receive({ ...message, event: "2", message: "2" }));
  assert.deepEqual(view().records, []);
  im.unbind(epoch);
});
test("AC02.2 pending actor change, valid new approval, and one receipt after reopen", async (t) => {
  const { team, peer, a, b, change, send, view } = setup(t);
  await enable(team, a);
  await enable(team, b);
  const goal = send("evidence");
  await team.work.run();
  const state = () => view(b).goals[0];
  const step = (action, more = {}) => change({ action, goal, version: state().version, ...more });
  step("propose", { tool: "record", text: "before" });
  step("approve", { digest: view(a).goals[0].card.digest });
  step("assign", { actor: b, text: "transfer" });
  assert.equal(await peer.work.dispatch(), false);
  step("accept");
  await peer.work.run();
  step("propose", { tool: "record", text: "after" });
  step("approve", { digest: state().card.digest });
  await peer.work.dispatch();
  await team.work.dispatch();
  assert.equal(state().state, "done");
  assert.deepEqual(
    team.db
      .prepare("SELECT actor FROM sample_receipt")
      .all()
      .map((row) => row.actor),
    [b],
  );
});
test("AC06.5 group restrictions invalidate old cards and isolate references", async (t) => {
  const { team, a, b, room, send, view, change, member } = setup(t);
  const manage = (fields) =>
    team.change({ id: room, key: randomUUID(), version: team.read().version, ...fields });
  await enable(team, a);
  const goal = send("group-source");
  await team.work.run();
  const source = view().records[0].id;
  assert.ok(manage({ action: "attach", source }));
  assert.equal(team.read().references.length, 1);
  const step = (action, more) =>
    change({ goal, version: view().goals[0].version, action, ...more });
  step("propose", { tool: "record", text: "note" });
  step("approve", { digest: view().goals[0].card.digest });
  manage({ action: "roomPolicy", setting: "block" });
  manage({ action: "roomPolicy", setting: "allow" });
  await team.work.dispatch();
  assert.equal(view().goals[0].state, "answered");
  assert.equal(team.db.prepare("SELECT COUNT(*) n FROM sample_receipt").get().n, 0);
  member("remove", b);
  assert.equal(team.read().references.length, 0);
  assert.equal(manage({ action: "attach", source }), null);
});
test("AC02.1 handoff invalidates approval and conserves budget", async (t) => {
  const { team, a, b, change, send, view } = setup(t);
  await enable(team, a);
  await enable(team, b);
  const goal = send("evidence");
  await team.work.run();
  const status = () => view(b).goals[0];
  const step = (action, fields = {}) =>
    change({ goal, version: status().version, action, ...fields });
  step("propose", { text: "first", tool: "record" });
  const old = view().goals[0].card.digest;
  step("assign", { actor: b, text: "check" });
  assert.equal(status().spent, 1);
  assert.throws(() => step("approve", { digest: old }));
  step("accept");
  await team.work.run();
  step("propose", { text: "second", tool: "record" });
  assert.throws(() => step("approve", { digest: old }));
  assert.equal(status().spent, 2);
  assert.equal(status().steps, 2);
  assert.equal(JSON.parse(status().events[2].payload).remaining, 1);
  step("reject", { digest: status().card.digest });
  assert.throws(() => step("propose", { text: "third", tool: "record" }));
});
const windowsPeer =
  process.platform === "win32" && process.arch === "x64" && process.version === "v24.16.0";
for (const transport of windowsPeer ? ["http", "sse", "stdio"] : ["http", "sse"])
  test(`AC06.1 V3 consent, discovery and approval ${transport}`, async (t) => {
    const { team, a, send, view, change } = setup(t);
    const cap = team.work.capability;
    const snapshot = () => cap.card(a, transport);
    if (!windowsPeer) assert.throws(() => cap.card(a, "stdio"));
    await assert.rejects(cap.update(a, transport, "consent", `${snapshot()}x`));
    assert.throws(() => cap.active(a));
    await cap.update(a, transport, "consent", snapshot());
    assert.throws(() => cap.active(a));
    await cap.update(a, transport, "confirm", snapshot());
    for (const tool of ["inspect", "record", "revoked"]) {
      const goal = send("synthetic");
      await team.work.run();
      const state = () => view().goals.at(-1);
      const issue = (action, more) => change({ action, goal, version: state().version, ...more });
      issue("propose", {
        text: "private-argument",
        tool: tool === "inspect" ? "inspect" : "record",
      });
      const digest = state().card.digest;
      for (let i = 0; i < 50; i++)
        assert.throws(() => issue("approve", { digest: i.toString(16).padStart(64, "0") }));
      issue("approve", { digest });
      assert.throws(() => issue("approve", { digest }));
      if (tool === "revoked") await cap.update(a, transport, "revoke", snapshot());
      assert.equal(await team.work.dispatch(), true);
      assert.equal(await team.work.dispatch(), false);
      assert.equal(state().state, tool === "revoked" ? "answered" : "done");
    }
    const rows = team.db.prepare("SELECT * FROM sample_receipt").all();
    assert.equal(rows.length, 2);
    assert.doesNotMatch(JSON.stringify(rows), /private-argument/);
  });
test("AC06.1 STDIO owner route, locked launch, identity and dispatch loss", async (t) => {
  const { team, peer, config, a, change, send, view, connections } = setup(t);
  const { app, control } = teamApi(config);
  connections.add(control.db);
  const origin = "http://127.0.0.1:3000";
  const api = (action = "", snapshot) =>
    app.request(`${origin}/capability/${a}/stdio${action}`, {
      method: action ? "POST" : "GET",
      headers: {
        host: "127.0.0.1:3000",
        origin,
        "content-type": "application/json",
        authorization: `Bearer ${config.token}`,
      },
      body: action ? JSON.stringify(snapshot) : undefined,
    });
  if (!windowsPeer) {
    assert.equal((await api()).status, 403);
    return;
  }
  let mode = "normal",
    started = 0,
    locked = 0;
  const sent = [];
  const spawn = childProcess.spawn;
  const stage = join(config.dir, ".stdio-peer");
  t.mock.method(childProcess, "spawn", (file, args, options) => {
    assert.equal(options.cwd, stage);
    assert.equal(options.shell, false);
    assert.equal(file, join(stage, "node.exe"));
    assert.throws(() => writeFileSync(file, "changed"));
    assert.throws(() => renameSync(file, `${file}.other`));
    assert.throws(() => renameSync(stage, `${stage}.other`));
    assert.throws(() => writeFileSync(join(stage, "extra.dll"), "synthetic"));
    locked++;
    const proc = spawn(
      file,
      args,
      mode === "identity" ? { ...options, env: { ...options.env, EXTRA: "synthetic" } } : options,
    );
    started++;
    const write = proc.stdin.write.bind(proc.stdin);
    proc.stdin.write = (data) => {
      const { method } = JSON.parse(data);
      sent.push(method);
      if (mode === "loss" && method === "tools/call") {
        proc.kill();
        return true;
      }
      return write(data);
    };
    return proc;
  });
  const card = async () => (await (await api()).json()).snapshot;
  const original = await card();
  const target = JSON.parse(JSON.parse(original).target);
  assert.ok(target.dependencies.length > 40 && target.launcher.length === 3);
  assert.equal(started, 0);
  for (const item of [
    target.binary,
    target.dependencies[0][1],
    target.launcher[0][1],
    target.environmentVersion,
    target.args.at(-2),
  ]) {
    assert.notEqual((await api("/consent", original.replace(item, "changed"))).status, 200);
  }
  assert.equal(started, 0);
  mode = "identity";
  assert.notEqual((await api("/consent", original)).status, 200);
  assert.equal(started, 1);
  assert.deepEqual(sent, []);
  assert.equal(JSON.parse(await card()).current.state, "revoked");
  mode = "normal";
  assert.equal((await api("/consent", await card())).status, 200);
  assert.deepEqual(sent, ["initialize", "notifications/initialized", "tools/list"]);
  assert.throws(() => team.work.capability.active(a));
  assert.equal((await api("/confirm", await card())).status, 200);
  assert.equal(started, 2);
  async function approve() {
    const goal = send("synthetic");
    await team.work.run();
    const state = () => view().goals.at(-1);
    const issue = (action, more) => change({ action, goal, version: state().version, ...more });
    issue("propose", { tool: "record", text: "synthetic" });
    issue("approve", { digest: state().card.digest });
    return state;
  }
  const revoked = await approve();
  assert.equal((await api("/revoke", await card())).status, 200);
  await peer.work.dispatch();
  assert.equal(revoked().state, "answered");
  assert.equal(started, 2);
  assert.equal((await api("/consent", await card())).status, 200);
  assert.equal((await api("/confirm", await card())).status, 200);
  mode = "loss";
  const lost = await approve();
  await peer.work.dispatch();
  assert.equal(lost().state, "unknown");
  assert.equal(started, 4);
  assert.equal(locked, started);
  assert.equal(sent.filter((x) => x === "tools/call").length, 1);
  assert.equal(existsSync(stage), false);
  const reopened = openTeam(config);
  try {
    assert.equal(await reopened.work.dispatch(), false);
    assert.equal(reopened.db.prepare("SELECT COUNT(*) n FROM sample_receipt").get().n, 0);
  } finally {
    reopened.db.close();
  }
  mode = "normal";
  const cap = team.work.capability;
  const before = sent.length;
  const discovery = cap.update(a, "stdio", "consent", await card());
  const other = peer.work.capability;
  await other.update(a, "stdio", "revoke", other.card(a, "stdio"));
  await assert.rejects(discovery);
  assert.equal(sent.length, before);
  assert.equal(started, 5);
  const fresh = await card();
  mkdirSync(stage);
  writeFileSync(join(stage, "node.exe"), "synthetic");
  assert.notEqual((await api("/consent", fresh)).status, 200);
  assert.equal(started, 5);
  assert.ok(existsSync(join(stage, "node.exe")));
});
test("AC06.2 skills load only on demand, deny after revocation, preserve tool order", async (t) => {
  const { team, send, a, view } = setup(t);
  const { toolMenu } = await import("../../dist/packages/core/src/skills.js");
  const names = Array.from({ length: 30 }, (_, i) => String(i));
  assert.deepEqual(toolMenu(names), toolMenu([...names].reverse()));
  assert.deepEqual(toolMenu([...names, "next"]), ["search_tools"]);
  const c = team.work.capability;
  c.mount(a, c.skill(a).epoch, true);
  for (const input of ["alpha", "alpha", "/check"]) {
    send(input);
    await team.work.run();
  }
  assert.equal(JSON.parse(view().records.at(-1).text).status, "match");
  c.mount(a, c.skill(a).epoch, false);
  send("/check");
  await team.work.run();
  assert.match(view().records.at(-1).text, /未启用/);
  assert.deepEqual(
    team.db
      .prepare("SELECT action FROM skill_use ORDER BY rowid")
      .all()
      .map((r) => r.action),
    ["mount", "load", "unmount", "deny"],
  );
});
test("AC06.3 untrusted messages cannot grant tools or mutate membership", async (t) => {
  const { team, send, view } = setup(t);
  for (let n = 0; n < 30; n++) {
    send(
      JSON.stringify({
        action: ["approve", "join", "consent", "assign", "mount", "record"][n % 6],
        actor: "external",
        n,
      }),
    );
    assert.ok(await team.work.run());
  }
  assert.equal(view().records.length, 60);
  for (const table of ["capability", "proposal", "sample_receipt", "skill_use", "delivery"])
    assert.equal(team.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0);
  assert.equal(team.read().members.length, 2);
});
test("AC07.1 cancelled parent denies further child execution", async (t) => {
  const { config } = fixture(t);
  const { evaluatePair } = await import("../../dist/packages/worker/src/comparison.js");
  let checks = 0;
  await assert.rejects(
    evaluatePair(
      config.dir,
      [
        { id: "a", value: "1" },
        { id: "b", value: "1" },
      ],
      true,
      () => ++checks <= 2,
    ),
  );
  assert.equal(checks, 3);
});
test("AC03.2 independent processes contend for last proposal and expired assignment", async (t) => {
  const { fork } = await import("node:child_process");
  const { once } = await import("node:events");
  const { team, send, config, a, b, view } = setup(t);
  const goal = send("one");
  await team.work.run();
  await enable(team, a);
  const race = async (commands) => {
    const children = commands.map(() =>
      fork(new URL("./p6-crash-child.mjs", import.meta.url), [], { execArgv: [] }),
    );
    try {
      await Promise.all(
        children.map(async (child, i) => {
          const ready = once(child, "message");
          child.send({
            config,
            compete: { key: randomUUID(), goal, version: view().goals[0].version, ...commands[i] },
          });
          assert.equal((await ready)[0], "ready");
        }),
      );
      const results = children.map((child) => once(child, "message"));
      for (const child of children) child.send("start");
      assert.deepEqual((await Promise.all(results)).map((row) => row[0]).sort(), ["lost", "won"]);
    } finally {
      for (const child of children) child.kill();
    }
  };
  team.db.exec("UPDATE work SET cap=1;UPDATE allowance SET cap=1");
  await race(["first", "second"].map((text) => ({ action: "propose", tool: "record", text })));
  assert.equal(view().goals[0].spent, 1);
  team.db.exec("UPDATE work SET claimUntil=0");
  await race([a, b].map((actor) => ({ action: "take", actor, text: "renew" })));
  assert.equal(view().goals[0].state, "offered");
  assert.equal(team.db.prepare("SELECT COUNT(*) n FROM proposal WHERE state='pending'").get().n, 0);
});
for (const platform of ["feishu", "telegram", "dingtalk"])
  test(`AC04.1 synthetic route ${platform}`, async (t) => {
    const { team, change, a, room } = setup(t);
    const proof = new WeakSet();
    const im = team.work.channel((m) => (proof.has(m) ? m : null));
    const code = "1234567890abcdef";
    const base = {
      platform,
      bot: "bot",
      tenant: "tenant",
      sender: "u",
      chat: "chat",
      audience: "members",
      actor: a,
      boundary: { earliest: 0, latest: 1 },
    };
    const sent = [];
    for (const kind of ["private", "group"]) {
      const workspace = kind === "private" ? a : room;
      const epoch = im.bind({ ...base, kind, workspace }, 1, code);
      const inbound = (id, text) => {
        const m = {
          ...base,
          kind,
          event: id,
          message: id,
          thread: "thread",
          time: { earliest: 2, latest: 3 },
          text,
          mentions: ["bot"],
        };
        proof.add(m);
        return im.receive(m);
      };
      if (kind === "private")
        assert.equal(inbound("pair", platform === "feishu" ? "hello" : `/pair ${code}`), "paired");
      const goal = inbound("1", "check");
      assert.equal(inbound("1", "check"), "duplicate");
      await team.work.run();
      const state = () => team.work.show(workspace, a).goals.at(-1);
      const step = (action, data) => change({ goal, action, version: state().version, ...data });
      step("propose", { tool: "reply", text: "confirmed" });
      step("approve", { digest: state().card.digest });
      assert.ok(
        await team.work.dispatch(async (exact) => {
          sent.push(JSON.parse(exact));
          return "received";
        }),
      );
      assert.equal(sent.at(-1).epoch, epoch);
      assert.equal(sent.at(-1).thread, "thread");
      assert.equal(state().delivery.state, "accepted");
      assert.equal(await team.work.dispatch(), false);
      inbound("2", "late");
      im.unbind(epoch);
      assert.equal(await team.work.run(), false);
    }
    assert.equal(sent.length, 2);
  });
test("AC03.1 inbox excludes another consumer independently of session mutex", async (t) => {
  const { team, peer, send, view } = setup(t);
  send("one");
  send("two");
  const running = team.work.run();
  assert.equal(await peer.work.run(), false);
  await running;
  const session = team.db.prepare("SELECT session FROM room").get().session;
  await withSessionLock(team.db, session, async () => assert.equal(await peer.work.run(), false));
  assert.equal(await team.work.run(), true);
  assert.deepEqual(
    view().goals.map((g) => g.state),
    ["answered", "answered"],
  );
});
