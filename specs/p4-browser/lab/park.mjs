// Pi-only capability probe. No network or browser, and no production tool registration.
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

const wake = defineSignal({ name: "lab.browser.resume", version: 1, schema: obj({ ref: str() }) });
for (const barrier of ["approved", "first-field", "held"]) {
  test("AC03.3 same tool Task after " + barrier, { timeout: 15000 }, async (t) => {
    let h,
      task,
      model = 0,
      buttons = 0,
      held = 0,
      posted = 0,
      resumed = false,
      discarded = 0;
    t.after(async () => {
      if (h) await h.close(ctx);
    });
    const file = join(fixture(t).config.dir, "session.sqlite");
    async function open(id) {
      const models = createModels(),
        faux = fauxProvider(),
        registry = createRegistry();
      models.setProvider(faux.provider);
      faux.setResponses(
        Array(3).fill(() =>
          ++model === 1
            ? fauxAssistantMessage([fauxToolCall("register", { alias: "guest" }, { id: "one" })], {
                stopReason: "toolUse",
              })
            : fauxAssistantMessage("ok"),
        ),
      );
      const tool = defineTool({
        name: "register",
        description: "isolated test",
        parameters: obj({ alias: str() }),
        callers: ["model"],
        replay: "safe",
        async execute(args, api) {
          assert.equal(task, api.taskId);
          assert.equal(args.alias, "guest");
          for (const point of ["approved", "first-field", "held"]) {
            if (point === "held") {
              buttons++;
              held++;
            }
            if (!resumed && barrier === point) {
              if (held) {
                discarded++;
                held--;
              }
              return { kind: "sleep", signals: [wake.key("resume")], checkpoint: "resume" };
            }
          }
          assert.equal(held, 1);
          posted++;
          held--;
          return { output: [{ type: "text", text: "confirmed" }] };
        },
      });
      const gate = hook(ToolTask, {
        async beforeTool(call, api) {
          assert.equal(call.id, "one");
          task ??= api.taskId;
          assert.equal(task, api.taskId);
        },
      });
      registry.install(defineExtension({ name: "probe", tools: [tool], hooks: [gate] }));
      h = await Harness.open(
        await openNodeSqliteStorage(file),
        { models, registry, settings: { toolExecution: "sequential", retry: { enabled: false } } },
        ctx,
      );
      const root = await h.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
      return id
        ? h.submission(id, ctx)
        : root.submit({ type: "input", requestId: "register", content: "synthetic" }, ctx);
    }
    const original = await open();
    for (let i = 0; i < 300; i++) {
      if (task && (await h.getTask(task, ctx)).state.status === "sleeping") break;
      await delay(10);
    }
    assert.equal((await h.getTask(task, ctx)).state.status, "sleeping");
    assert.deepEqual([held, posted, discarded], [0, 0, Number(barrier === "held")]);
    await h.close(ctx);
    h = undefined;
    const next = await open(original.id);
    assert.equal(original.id, next.id);
    resumed = true;
    await h.signal(task, wake, "resume", { ref: "one" }, ctx);
    assert.equal((await next.wait(ctx)).status, "done");
    assert.deepEqual([buttons, held, posted, model], [1 + discarded, 0, 1, 2]);
  });
}
