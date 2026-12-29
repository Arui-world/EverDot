import test from "node:test";
import assert from "node:assert/strict";
import { browserManifest } from "../../dist/packages/core/src/browser-manifest.js";
import { parseBrowserGoal, plan } from "../../dist/packages/core/src/browser.js";
import { hash } from "../../dist/packages/evidence/src/vault.js";

const make = () => {
  const spec = parseBrowserGoal(
    JSON.stringify({
      key: "k",
      objective: "test",
      activityId: "garden",
      result: "browser_register",
      alias: "guest",
      slot: "am",
      intervalMs: 1,
    }),
  );
  const identity = { instance: "instance", authority: 1, dot: "dot", goal: "goal" };
  const def = { ...identity, spec };
  const conditions = hash("version-1");
  function period(period, previous) {
    const event = `e${period}`,
      session = `s${period}`,
      submission = 1;
    const actions = plan(spec, period).map((name, j) => {
      const ordinal = j + 1,
        id = `${event}-${ordinal}`;
      const origin = {
        ...identity,
        version: 1,
        period,
        event,
        session,
        submission,
        task: ordinal,
        call: id,
        ordinal,
      };
      const before = hash("page");
      return {
        ...origin,
        name,
        before,
        after: before,
        receipt: hash(id),
        parameters: hash(name),
        attempts: [{ id, seq: ordinal, proof: hash(id), status: "selected" }],
        outlet: ["list", "detail", "download", "submit"].includes(name) ? hash("network") : null,
        object: ["download", "capture"].includes(name)
          ? {
              ...origin,
              type: name,
              attempt: id,
              page: before,
              conditions,
              key: id,
              length: 10,
              digest: hash("same bytes"),
            }
          : null,
      };
    });
    return {
      event,
      session,
      submission,
      file: `file${period}`,
      task: 1,
      input: hash("input"),
      answerId: 2,
      answer: hash("answer"),
      previous,
      conditions,
      actions,
      approval: period === 2 ? hash("approval") : null,
      terminal: period === 2 ? hash("success") : null,
    };
  }
  const first = period(1, null);
  const progress = browserManifest(def, [first], hash, null);
  assert.equal(progress.body, null);
  return { def, periods: [first, period(2, progress.previous)] };
};
test("AC01.4 original evidence binds period, attempt, task, category, and original file", () => {
  const { def, periods } = make();
  const { manifest, body } = browserManifest(def, periods, hash, "receipt");
  assert.equal(body, `活动 garden 报名成功。回执 receipt。证据 ${hash(manifest)}。`);
  assert.throws(() => browserManifest(def, periods, hash, null));
  for (const corrupt of [
    (b, a) => {
      b.actions[5].object = a.actions[5].object;
    },
    (b) => {
      b.actions[4].object.goal = "other";
    },
    (b) => {
      b.actions[5].object.attempt = "other";
    },
    (b) => b.actions[4].object.task++,
    (b) => {
      b.actions[5].object.type = "download";
    },
    (b) => {
      b.actions[4].object.length = 65537;
    },
    (b) => {
      b.actions[5].object.digest = "";
    },
    (b) => {
      b.actions[5].object = null;
    },
    (b) => {
      b.actions[2].outlet = null;
    },
    (b) => {
      b.actions[3].attempts[0].seq = 1;
    },
    (b) => b.actions.splice(2, 1),
    (b) => b.actions.reverse(),
    (b) => {
      b.previous = hash("wrong");
    },
    (b) => {
      b.conditions = hash("other");
    },
    (b) => {
      b.terminal = null;
    },
    (b, a) => {
      b.file = a.file;
    },
  ]) {
    const copy = structuredClone(periods);
    corrupt(copy[1], copy[0]);
    assert.throws(() => browserManifest(def, copy, hash, "receipt"), corrupt.toString());
  }
});
