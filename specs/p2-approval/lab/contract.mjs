import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fixture } from "../../../tests/app/fixture.mjs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxToolCall,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import {
  Harness,
  createRegistry,
  defineExtension,
  defineSignal,
  defineTool,
  hook,
  ToolTask,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";

const signal = defineSignal({ name: "test.decision", version: 1, schema: obj({ ref: str() }) });
async function probe(t, values, mode = "parallel", scenario = "normal") {
  const dir = fixture(t).config.dir;
  let harness,
    submitted,
    waiting,
    model = 0,
    executions = 0,
    approved = false,
    confirmed = false;
  const raw = [],
    rounds = [],
    refs = [];
  let closing,
    entries = 0,
    blocked = 0;
  t.after(async () => {
    if (harness) await harness.close(ctx);
  });
  async function open() {
    const models = createModels(),
      faux = fauxProvider(),
      registry = createRegistry();
    models.setProvider(faux.provider);
    faux.setResponses(
      Array(3).fill(() => {
        if (model >= 2 || (scenario === "unknown" && executions)) {
          blocked++;
          return fauxAssistantMessage("", { stopReason: "error", errorMessage: "blocked" });
        }
        model++;
        return model === 1
          ? fauxAssistantMessage(
              values.map((text, i) => fauxToolCall("save", { text }, { id: `call${i}` })),
              { stopReason: "toolUse" },
            )
          : fauxAssistantMessage("ok");
      }),
    );
    const tool = defineTool({
      name: "save",
      description: "synthetic",
      parameters: obj({ text: str() }),
      replay: "safe",
      prepareArguments(args) {
        raw.push(args.text);
        if (typeof args.text !== "string") throw Error("invalid");
        return { text: args.text };
      },
      async execute(args, api) {
        assert.equal(api.taskId, waiting);
        assert.equal(args.text, values[0]);
        if (!approved) throw Error("unapproved");
        entries++;
        if (!confirmed) {
          executions++;
          confirmed = true;
        }
        if (scenario === "replay" && entries === 1) closing = harness.close(ctx);
        if (scenario === "exhausted") model = 2;
        if (scenario === "unknown")
          return { output: [{ type: "text", text: "unknown" }], isError: true };
        return { output: [{ type: "text", text: "confirmed" }] };
      },
    });
    const hooks = [
      hook(ToolTask, {
        async beforeTool(call, api, context) {
          const task = await harness.getTask(api.taskId, context);
          const entry = await api.entry(task.input.assistant, context);
          const calls = entry.model[0].content.filter((c) => c.type === "toolCall");
          rounds.push(calls.length);
          if (calls.length !== 1) return { block: "multiple" };
          assert.deepEqual(calls[0].arguments, call.arguments);
          refs.push([api.taskId, task.input.assistant, call.id]);
          waiting = api.taskId;
          if (scenario === "early") approved = true;
          if (!(await api.readSignal(signal, "key", context)))
            return { sleep: { signals: [signal.key("key")] } };
          if (!approved) return { block: "denied" };
        },
      }),
    ];
    // Production registration is exercised at Harness.open in approval-boundaries.test.mjs.
    registry.install(defineExtension({ name: "gate", tools: [tool], hooks }));
    const storage = await openNodeSqliteStorage(join(dir, "session.sqlite"));
    harness = await Harness.open(
      storage,
      { models, registry, settings: { toolExecution: mode, retry: { enabled: false } } },
      ctx,
    );
    const root = await harness.root(ctx, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });
    return submitted
      ? await harness.submission(submitted, ctx)
      : await root.submit({ type: "input", requestId: "request", content: "test" }, ctx);
  }
  const first = await open();
  submitted = first.id;
  if (values.length === 1 && typeof values[0] === "string") {
    for (let i = 0; i < 250; i++) {
      if (waiting && (await harness.getTask(waiting, ctx)).state.status === "sleeping") break;
      await delay(10);
    }
    assert.ok(waiting);
    assert.equal((await harness.getTask(waiting, ctx)).state.status, "sleeping");
    assert.equal(executions, 0);
    approved = true;
    await harness.close(ctx);
    const second = await open();
    assert.equal(second.id, submitted);
    await harness.signal(waiting, signal, "key", { ref: "id" }, ctx);
    const result = await second.wait(ctx).catch(() => null);
    if (scenario === "replay") {
      await closing;
      const third = await open();
      harness.resume();
      assert.equal((await third.wait(ctx)).status, "done");
      assert.equal(entries, 2);
    } else if (scenario === "normal") assert.equal(result.status, "done");
    else if (scenario === "early") assert.equal(result.status, "done");
    else assert.equal(blocked, 1);
    assert.deepEqual(refs[0], refs[1]);
    assert.equal(executions, 1);
  } else {
    await first.wait(ctx);
    assert.equal(executions, 0);
    if (values.length > 1) assert.deepEqual(rounds, [2, 2]);
    else assert.deepEqual(raw, values);
  }
  assert.equal(model, scenario === "unknown" ? 1 : 2);
  await harness.close(ctx);
  harness = undefined;
}
for (const value of [42, true, null, "42"]) test(`raw ${typeof value}`, (t) => probe(t, [value]));
for (const scenario of ["unknown", "replay", "early", "exhausted"])
  test(scenario, (t) => probe(t, ["x"], "parallel", scenario));
for (const mode of ["parallel", "sequential"])
  test(`round ${mode}`, (t) => probe(t, ["a", "b"], mode));
