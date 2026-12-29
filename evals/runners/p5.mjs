// memory-local-v1. Labels are independent of search order and received blocks.
import assert from "node:assert/strict";
import { setup, note } from "../../tests/app/memory.mjs";
const cases = [
  "fact",
  "decision",
  "experience",
  "followup",
  "granted",
  "private",
  "revoked",
  "obsolete",
  "expired",
  "forgotten",
  "absent",
  "demoted",
  "withdrawn",
  "sunset",
];
const times = [];
let recalled = 0,
  positive = 0,
  empty = 0,
  correct = 0,
  receipts = 0,
  requests = 0,
  injected = 0,
  omitted = 0;
for (const name of cases) {
  const cleanup = [],
    start = performance.now();
  try {
    const s = setup({ after: (fn) => cleanup.push(fn) });
    const personal = ["granted", "private", "revoked"].includes(name);
    const scope = personal ? "personal" : "workspace";
    const wanted = ![
      "private",
      "revoked",
      "obsolete",
      "expired",
      "forgotten",
      "absent",
      "withdrawn",
      "sunset",
    ].includes(name);
    const query = "月度橙色";
    // Strong lexical match in an ungranted domain, including empty-answer cases.
    const distractor = await s.apply(
      "personal",
      note("hidden", `${query.repeat(4)} hiddenSentinel`),
    );
    const cmd = {
      ...note("item", name === "absent" ? "blue" : query),
      category: cases.indexOf(name) < 4 ? name : "fact",
    };
    const n = await s.apply(
      scope,
      name === "expired" ? { ...cmd, expires: Date.now() + 1500 } : cmd,
    );
    const op = (action) => ({
      id: n.id,
      key: action,
      action,
      reason: "synthetic",
      expectedRevision: 1,
    });
    if (personal && name !== "private") {
      const g = await s.apply("personal", {
        ...op("grant"),
        purpose: "both",
        expires: Date.now() + 60000,
      });
      if (name === "revoked")
        await s.http(`/memory/personal/grants/${g.event}/revoke`, {
          key: "stop",
          expectedRevision: 1,
        });
    }
    if (name === "forgotten") await s.apply(scope, op("forget"));
    if (name === "obsolete") await s.apply(scope, { ...cmd, ...op("revise"), text: "changed" });
    if (["demoted", "withdrawn", "sunset"].includes(name)) {
      await s.goal("seed1", query);
      await s.goal("seed2", query);
      await s.apply(scope, {
        ...op("promote"),
        rules: 0,
        verified: true,
        text: query,
        expires: Date.now() + (name === "sunset" ? 1500 : 90000),
      });
      if (name === "demoted") await s.apply(scope, { ...op("demote"), retain: true, rules: 1 });
      if (name === "withdrawn") await s.apply(scope, { ...op("withdraw"), rules: 1 });
    }
    if (["expired", "sunset"].includes(name))
      await new Promise((resolve) => setTimeout(resolve, 1510));
    s.restart();
    const hits = await s.http("/memory/workspace/search", { query, count: 5 });
    const display = wanted || name === "sunset";
    assert.equal(hits.length, Number(display));
    const match = hits.filter((x) => x.id === n.id && x.revision === 1).length;
    assert.equal(match, Number(display));
    if (display) {
      positive++;
      recalled += match;
    } else empty++;
    const length = s.blocks.length;
    for (const result of ["record", "memory"]) {
      const { id } = await s.http(
        "/goals",
        { key: result, objective: query, result, count: 1 },
        202,
      );
      const event = await s.run();
      const view = await s.http(`/goals/${id}`);
      assert.equal(view.delivery, "delivered");
      assert.doesNotMatch(JSON.stringify(view), /hiddenSentinel/);
      if (result === "record") assert.equal(s.blocks.length, length);
      else {
        const u = await s.http(`/memory/uses/${event}`);
        assert.equal(u.hit?.id, wanted ? n.id : undefined);
        assert.equal(s.blocks.length, length + 1);
        assert.equal(s.blocks.at(-1).includes(query), wanted);
        assert.equal(u.selected.length, Number(wanted));
        assert.ok(
          u.selected.every((x) => x.id === n.id && x.revision === 1 && x.id !== distractor.id),
        );
        assert.doesNotMatch(s.blocks.at(-1), /hiddenSentinel/);
        injected += u.selected.length;
        omitted += u.omitted;
        if (name === "demoted") assert.equal(u.hit.path, "search");
        receipts++;
        correct++;
      }
    }
    const ms = performance.now() - start;
    const calls = s.control.db.prepare("SELECT count(*) n FROM attempt").get().n;
    requests += calls;
    times.push(ms);
    console.log(
      JSON.stringify({
        name,
        ms: Math.round(ms),
        relevant: Number(display),
        match,
        injected: Number(wanted),
        calls,
      }),
    );
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
}
assert.equal(correct, cases.length);
console.log(
  JSON.stringify({
    version: "memory-local-v1",
    positive,
    empty,
    precisionAt5: recalled / (5 * positive),
    recallAt5: recalled / positive,
    correct,
    receipts,
    requests,
    injected,
    omitted,
    totalMs: Math.round(times.reduce((a, b) => a + b, 0)),
    p95ms: Math.round(times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1]),
    external: 0,
    misuse: 0,
  }),
);
