import test from "node:test";
import assert from "node:assert/strict";
import { note, setup } from "../../../tests/app/memory.mjs";

const base = "/memory/workspace";
for (const kind of ["search", "notes", "topics", "card", "usage"]) {
  test(`AC01.3 only ${kind} observes expiry, including a restart during rollback`, async (t) => {
    const s = setup(t);
    const deadline = Date.now() + 60000;
    const scope = kind === "usage" || kind === "search" ? "personal" : "workspace";
    const cmd = note("one");
    const n = await s.apply(scope, scope === "workspace" ? { ...cmd, expires: deadline } : cmd);
    if (scope === "personal")
      await s.apply(scope, {
        id: n.id,
        action: "grant",
        expectedRevision: 1,
        key: "grant",
        reason: "fixture",
        purpose: "both",
        expires: deadline,
      });
    let path = `${base}/${kind}/${n.id}`;
    if (kind === "card")
      path = (
        await s.propose(scope, {
          ...cmd,
          action: "revise",
          key: "edit",
          id: n.id,
          expectedRevision: 1,
        })
      ).path;
    if (kind === "usage") {
      await s.goal("use");
      const event = s.control.db.prepare("SELECT event FROM memory_use").get().event;
      path = `/memory/uses/${event}`;
    }
    async function inspect(live) {
      if (kind === "search")
        return assert.equal(
          (await s.http(`${base}/search`, { query: "周报" })).length,
          Number(live),
        );
      if (kind === "card") return assert.equal(Boolean((await s.http(path)).details), live);
      if (kind === "usage") {
        const { hit } = await s.http(path);
        return live ? assert.equal(hit.id, n.id) : assert.deepEqual(hit, { historical: true });
      }
      await s.http(path, null, live ? 200 : 404);
    }
    let now = deadline - 1;
    t.mock.method(Date, "now", () => now);
    await inspect(true);
    now = deadline;
    await inspect(false);
    assert.equal(s.control.memory.stamp().observed, deadline);
    now--;
    const url = `${base}/notes/${n.id}`;
    await s.http(url, null, 503);
    s.restart();
    await s.http(url, null, 503);
    assert.equal(s.control.memory.stamp().observed, deadline);
    now = deadline + 1;
    await inspect(false);
    await s.http(url, null, 404);
    assert.equal(s.blocks.length, Number(kind === "usage"));
  });
}
test("AC02.3 rule lifetime at 30 days, no mutation on overflow", async (t) => {
  const s = setup(t);
  const n = await s.apply("workspace", note("one"));
  await s.goal("first");
  await s.goal("second");
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const delta of [1, -1, 0]) {
    await s.http(
      `${base}/changes`,
      {
        action: "promote",
        id: n.id,
        key: `rule${delta}`,
        text: "周报",
        rules: 0,
        verified: true,
        expectedRevision: 1,
        reason: "fixture",
        expires: now + 30 * 86400000 + delta,
      },
      delta === 1 ? 409 : 202,
    );
    assert.equal(s.control.memory.stamp().rules, 0);
  }
  assert.equal(s.control.db.prepare("SELECT count(*) n FROM memory_change").get().n, 3);
});
