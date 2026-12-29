import assert from "node:assert/strict";
import { fixture, request } from "./fixture.mjs";
import { keys } from "./private.mjs";
import { createApi } from "../../dist/apps/server/src/api.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { enqueue, dispatch } from "../../dist/packages/worker/src/outbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { tick } from "../../dist/packages/worker/src/goals.js";
export const note = (key, text = "周报结果") => ({
  action: "create",
  key,
  text,
  topic: "合成",
  source: "owner",
  category: "fact",
  observed: 1,
  expectedRevision: 0,
  reason: "fixture",
});
export function setup(t) {
  const { config, connections } = fixture(t);
  config.keys = keys();
  const connect = (mode = "memory") => {
    const api = createApi(config, () => {}, mode);
    connections.add(api.control.db);
    return api;
  };
  let api = connect("memory-init");
  const restart = () => {
    api.control.db.close();
    api = connect();
  };
  async function http(path, body, status = 200) {
    const res = await request(api.app, config, body, path);
    assert.equal(res.status, status, path);
    return res.json();
  }
  const blocks = [];
  async function run(checkpoint) {
    const s = api.control;
    tick(s);
    const w = consumer(s),
      job = w.claim();
    assert.ok(job, "no claim");
    const ok = await execute(s, w, job, {
      checkpoint,
      publish: (text) => enqueue(s, job, text),
      memoryInput: (block) => blocks.push(block),
    });
    assert.equal(ok, true);
    const row = s.db.prepare("SELECT state,error FROM event WHERE id=?").get(job.id);
    assert.notEqual(row.state, "review", JSON.stringify(row));
    if (row.state === "done")
      assert.equal(dispatch(s), !job.goal || job.goal.ordinal === job.goal.spec.count);
    return job.id;
  }
  async function propose(domain, cmd) {
    const base = `/memory/${domain}`;
    const r = await http(`${base}/changes`, cmd, 202);
    await run();
    const info = await http(`${base}/changes/${r.event}`);
    const path = `${base}/approvals/${info.approval}`;
    const card = await http(path);
    const decide = (action = "approve", status = 200) =>
      http(
        `${path}/decisions`,
        { key: card.id, revision: card.revision, digest: card.digest, action },
        status,
      );
    return { ...r, path, card, decide };
  }
  async function apply(domain, cmd) {
    const p = await propose(domain, cmd);
    assert.ok(p.card.details);
    await p.decide();
    await run();
    const result = await http(`/memory/${domain}/changes/${p.event}`);
    assert.equal(result.effect, "confirmed");
    assert.equal(result.delivery, "delivered");
    return p;
  }
  async function goal(key, objective = "周报") {
    await http("/goals", { key, objective, result: "memory", count: 1 }, 202);
    const event = await run();
    return http(`/memory/uses/${event}`);
  }
  return {
    config,
    connect,
    restart,
    http,
    run,
    blocks,
    propose,
    apply,
    goal,
    get control() {
      return api.control;
    },
  };
}
