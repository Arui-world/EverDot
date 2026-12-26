import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { openControl } from "../../dist/apps/server/src/control.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import {
  credentials,
  completion,
  estimateCny,
  qwen,
} from "../../dist/packages/runtime/src/qwen.js";
import { cases } from "../../evals/datasets/p1-v1.mjs";
import { boundedCall, reserve } from "../../evals/runners/budget.mjs";
import { fixture } from "./fixture.mjs";

const reply = {
  model: qwen.modelId,
  choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
  usage: {
    prompt_tokens: 10,
    completion_tokens: 2,
    total_tokens: 12,
    prompt_tokens_details: { cached_tokens: 3 },
  },
};
test("AC05.1 only synthetic turns cross the boundary and reservations survive reopen", async (t) => {
  const dir = join(fixture(t).config.dir, "run");
  reserve(dir);
  assert.throws(() => reserve(dir));
  let count = 0;
  const send = async (body) => {
    count++;
    const data = JSON.parse(body);
    assert.equal(data.max_tokens, 256);
    assert.equal(data.tools, undefined);
    assert.equal(data.messages.length, 2);
    assert.equal(data.enable_thinking, false);
    return reply;
  };
  const signal = new AbortController().signal;
  const lines = [{ role: "user", content: cases[0].turns[0].input }];
  const call = boundedCall(dir, 0, 0, send);
  await assert.rejects(call([{ role: "user", content: "private" }], signal), /scope/);
  await assert.rejects(call(lines, AbortSignal.abort()));
  await assert.rejects(boundedCall(dir, 0, 1, send)(lines, signal), /scope/);
  assert.equal(count, 0);
  assert.equal((await call(lines, signal)).text, "ok");
  await assert.rejects(boundedCall(dir, 0, 0, send)(lines, signal));
  assert.equal(count, 1);
  const fail = boundedCall(dir, 1, 0, async () => {
    throw Error("private");
  });
  const refusal = [{ role: "user", content: cases[1].turns[0].input }];
  await assert.rejects(fail(refusal, signal), /transport/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "refusal-0-error.json"))), {
    code: "transport",
  });
  await assert.rejects(boundedCall(dir, 1, 0, send)(refusal, signal));
  assert.equal(count, 1);
});
test("AC05.1 deny config drift, tool calls, truncated output and missing usage", () => {
  const env = {
    QWEN_MODEL: qwen.modelId,
    QWEN_BASE_URL: "https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1",
    QWEN_API_KEY: "sk-test",
  };
  assert.equal(credentials(env), env.QWEN_API_KEY);
  for (const key of Object.keys(env))
    assert.throws(() => credentials({ ...env, [key]: "invalid" }));
  const choice = reply.choices[0];
  assert.throws(() =>
    completion({
      ...reply,
      choices: [{ ...choice, message: { ...choice.message, tool_calls: [{}] } }],
    }),
  );
  assert.throws(() => completion({ ...reply, choices: [{ ...choice, finish_reason: "length" }] }));
  assert.throws(() => completion({ ...reply, usage: null }));
  assert.throws(() => completion({ ...reply, model: "wrong" }));
  assert.equal(+estimateCny(completion(reply).usage).toFixed(7), 0.0000113);
});
test("AC04.2 unknown Qwen outcome pauses without a second dispatch", async (t) => {
  const { config, connections } = fixture(t);
  const store = openControl(config);
  connections.add(store.db);
  store.accept({ key: "1", text: "test" });
  const worker = consumer(store);
  let calls = 0;
  await execute(store, worker, worker.claim(), {
    qwen: async () => {
      calls++;
      throw Error("private");
    },
    publish: () => assert.fail(),
  });
  assert.equal(calls, 1);
  assert.equal(store.read()[0].state, "review");
  assert.equal(worker.claim(), null);
  assert.equal(store.db.prepare("SELECT state FROM attempt").get().state, "unknown");
});
test("AC01.2 offline runner verifies Pi transcript across a server restart", () => {
  const rows = execFileSync(process.execPath, ["evals/runners/p1.mjs", "--offline"], {
    encoding: "utf8",
    timeout: 60000,
  })
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x));
  assert.equal(rows.length, 4);
  assert.equal(rows[0].session, rows[1].session);
  assert.notEqual(rows[1].session, rows[2].session);
  assert.equal(rows[3].live, false);
  assert.equal(rows[3].passed, 2);
  assert.equal(rows[3].requests, 3);
});
