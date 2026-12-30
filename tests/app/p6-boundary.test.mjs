import test from "node:test";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { fixture } from "./fixture.mjs";
import { keys } from "./private.mjs";
import { openTeam } from "../../dist/apps/server/src/team.js";
import { exchange, target } from "../../dist/packages/runtime/src/team-mcp.js";
import { project, bounded } from "../../dist/packages/memory/src/audience.js";
import { randomUUID } from "node:crypto";

test("AC01.6 incomplete ledger cannot be reopened as empty", (t) => {
  const { config } = fixture(t);
  config.keys = keys();
  const s = openTeam(config, true);
  s.db.exec("DROP TABLE sample_receipt");
  s.db.close();
  assert.throws(() => openTeam(config), /incomplete/);
});
test("AC01.7 provenance chain and complete serialized byte budget", () => {
  const raw = {
    id: "r",
    room: "room",
    generation: 2,
    actor: "a",
    text: "current",
    kind: "observation",
    sources: [],
  };
  const rows = [
    raw,
    { ...raw, id: "old", generation: 1 },
    { ...raw, id: "s", kind: "judgment", sources: ["r", "old"] },
    { ...raw, id: "derived", kind: "judgment", sources: ["s"] },
    { ...raw, id: "invalid", kind: "other" },
  ];
  assert.deepEqual(
    project(rows, "room", 2, "a").map((p) => p.id),
    ["r"],
  );
  const many = Array.from({ length: 205 }, (_, i) => ({ ...raw, id: String(i) }));
  assert.equal(bounded(many).length, 200);
  const big = bounded(many.map((p) => ({ ...p, text: "观测".repeat(300) })));
  assert.ok(big.length > 0 && big.length < 200);
  assert.ok(Buffer.byteLength(JSON.stringify(big)) <= 25000);
});
test("AC06.4 V3 immutable local target, revoke during discovery and restart", async (t) => {
  const { config, connections } = fixture(t);
  config.keys = keys();
  const team = openTeam(config, true);
  connections.add(team.db);
  const a = team.change({ action: "createDot", key: "one", version: 0, name: "a", role: "r" }).id;
  const net = channel("net.client.socket");
  let connectionsMade = 0;
  const inc = () => {
    connectionsMade++;
  };
  net.subscribe(inc);
  t.after(() => net.unsubscribe(inc));
  const c = team.work.capability;
  for (const mode of ["http", "sse"]) {
    const count = connectionsMade;
    const snapshot = () => c.card(a, mode);
    const original = snapshot();
    await assert.rejects(exchange(mode, target(mode).replace("39471", "39472"), () => {}));
    await assert.rejects(exchange("stdio", "", () => {}));
    await assert.rejects(c.update(a, mode, "confirm", original));
    assert.equal(connectionsMade, count);
    const opening = c.update(a, mode, "consent", original);
    await c.update(a, mode, "revoke", snapshot());
    await assert.rejects(opening);
    assert.throws(() => c.active(a));
    await assert.rejects(c.update(a, mode, "consent", original));
    assert.equal(connectionsMade, count);
    await c.update(a, mode, "consent", snapshot());
    assert.equal(connectionsMade - count, 3);
    team.db.prepare("UPDATE capability SET manifest='[]' WHERE actor=?").run(a);
    await assert.rejects(c.update(a, mode, "confirm", snapshot()));
    assert.throws(() => c.active(a));
    assert.equal(connectionsMade - count, 3);
    await c.update(a, mode, "consent", snapshot());
    await c.update(a, mode, "confirm", snapshot());
    const peer = openTeam(config);
    connections.add(peer.db);
    assert.equal(peer.work.capability.active(a).epoch, c.active(a).epoch);
    await c.update(a, mode, "revoke", snapshot());
    assert.throws(() => peer.work.capability.active(a));
  }
});
test("AC03.3 deterministic cutoff, rollback, cancellation and equality", async (t) => {
  const { config, connections } = fixture(t);
  config.keys = keys();
  t.mock.method(Date, "now", () => 1000);
  const team = openTeam(config, true);
  connections.add(team.db);
  const issue = (data) =>
    team.change({ ...data, key: randomUUID(), version: team.read().version }).id;
  const actor = issue({ action: "createDot", name: "a", role: "r" });
  const room = issue({ action: "createGroup", name: "g" });
  issue({ action: "join", id: room, dot: actor });
  const goal = team.work.change({
    action: "send",
    room,
    actor,
    version: 3,
    key: "s",
    text: "x",
    cap: 0,
  }).id;
  const take = () =>
    team.work.change({ action: "take", actor, key: "take", version: 1, goal, text: "renew" });
  const cutoff = team.work.show(room, actor).goals[0].claimUntil;
  Date.now.mock.mockImplementation(() => 999);
  assert.throws(() => take());
  Date.now.mock.mockImplementation(() => cutoff - 1);
  assert.throws(() => take());
  Date.now.mock.mockImplementation(() => cutoff);
  assert.equal(take().version, 2);
  team.work.change({ action: "cancel", goal, key: "cancel", version: 2 });
  assert.throws(() => team.work.change({ action: "accept", goal, key: "accept", version: 3 }));
  assert.equal(await team.work.run(), false);
});
