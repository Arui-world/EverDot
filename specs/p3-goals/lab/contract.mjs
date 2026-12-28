import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync, existsSync, unlinkSync, writeFileSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fixture } from "../../../tests/app/fixture.mjs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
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
import { openGoalStorage } from "../../../dist/packages/runtime/src/goal-store.js";

const model = { provider: "faux", modelId: "faux-1" };
const wake = defineSignal({ name: "probe.resume", version: 1, schema: obj({ ref: str() }) });
async function probe(dir, stage) {
  const file = join(dir, "probe.db");
  let task,
    sub,
    paused = false,
    approved = false,
    claimed = false,
    attempts = 0,
    modelsUsed = 0;
  async function open() {
    const registry = createRegistry(),
      models = createModels(),
      f = fauxProvider();
    models.setProvider(f.provider);
    f.setResponses(
      Array(3).fill(() =>
        ++modelsUsed === 1
          ? fauxAssistantMessage(fauxToolCall("save", { text: "sample" }, { id: "c" }), {
              stopReason: "toolUse",
            })
          : fauxAssistantMessage("ok"),
      ),
    );
    const gate = hook(ToolTask, {
      async beforeTool(call, api, context) {
        task ??= api.taskId;
        assert.equal(task, api.taskId);
        if (!(await api.readSignal(wake, "decision", context)))
          return { sleep: { signals: [wake.key("decision")] } };
        if (stage === "awake" && !(await api.readSignal(wake, "resume", context)))
          return { sleep: { signals: [wake.key("resume")] } };
      },
    });
    const tool = defineTool({
      name: "save",
      description: "test",
      parameters: obj({ text: str() }),
      replay: "safe",
      async execute(args, api) {
        assert.equal(task, api.taskId);
        assert(approved);
        assert.equal(args.text, "sample");
        if (paused && stage === "execute")
          return { kind: "sleep", signals: [wake.key("resume")], checkpoint: "p" };
        if (!claimed) {
          claimed = true;
          if (stage === "claimed") return { kind: "sleep", signals: [wake.key("resume")] };
        }
        if (stage !== "claimed") {
          assert(!paused);
          attempts++;
        }
        return { output: [{ type: "text", text: "ok" }] };
      },
    });
    registry.install(defineExtension({ name: "probe", hooks: [gate], tools: [tool] }));
    const h = await Harness.open(await openNodeSqliteStorage(file), { models, registry }, ctx);
    const root = await h.root(ctx, { agent: { model } });
    const input = sub
      ? await h.submission(sub, ctx)
      : await root.submit({ type: "input", requestId: "e", content: "sample" }, ctx);
    sub ??= input.id;
    assert.equal(input.id, sub);
    h.resume();
    return { h, input };
  }
  const sleep = async (h, key) => {
    for (let i = 0; i < 500; i++) {
      const state = task && (await h.getTask(task, ctx))?.state;
      if (state?.status === "sleeping" && state.signals[0].key === key) return;
      await delay(5);
    }
    assert.fail("park not reached");
  };
  let { h, input } = await open();
  try {
    await sleep(h, "decision");
    approved = true;
    paused = true;
    const key = stage === "before" ? "decision" : "resume";
    if (stage !== "before") await h.signal(task, wake, "decision", { ref: "ok" }, ctx);
    await sleep(h, key);
    assert.equal(attempts, 0);
    await h.close(ctx);
    paused = false;
    ({ h, input } = await open());
    await sleep(h, key);
    await h.signal(task, wake, key, { ref: "ok" }, ctx);
    assert.equal((await input.wait(ctx)).status, "done");
    assert.equal(attempts, stage === "claimed" ? 0 : 1);
    assert.equal(modelsUsed, 2);
  } finally {
    await h.close(ctx);
  }
}
async function initialize(dir, point) {
  const db = new DatabaseSync(join(dir, "control.db"));
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS m(phase TEXT,fileId TEXT,root INTEGER,marker TEXT); INSERT INTO m SELECT 'allocated',NULL,NULL,'test' WHERE NOT EXISTS(SELECT 1 FROM m)",
    );
    const cut = (where) => {
      if (where === point) {
        writeFileSync(join(dir, "cut"), point);
        process.kill(process.pid, "SIGKILL");
      }
    };
    const m = db.prepare("SELECT * FROM m").get();
    cut("mapping");
    const storage = await openGoalStorage(
      join(dir, "session.db"),
      m,
      (id) => db.prepare("UPDATE m SET phase='initializing', fileId=?").run(id),
      cut,
    );
    const models = createModels(),
      f = fauxProvider();
    models.setProvider(f.provider);
    f.setResponses([fauxAssistantMessage("ok")]);
    const h = await Harness.open(storage, { models, registry: createRegistry() }, ctx);
    try {
      const root = await h.root(ctx, {
        agent: { model },
        init: async (tx, id) => {
          await tx.appendEntry(id, { kind: "everdot.binding", data: m.marker });
        },
      });
      cut("root");
      db.prepare("UPDATE m SET phase='submitting',root=?").run(root.id);
      const saved = await storage.submissionByRequest(root.id, "e", ctx);
      const submission = saved
        ? await h.submission(saved.id, ctx)
        : await root.submit({ type: "input", requestId: "e", content: "sample" }, ctx);
      cut("submitted");
      h.resume();
      assert.equal((await submission.wait(ctx)).status, "done");
      assert.equal((await storage.scanSubmissions({}, 2, undefined, ctx)).items.length, 1);
      db.exec("UPDATE m SET phase='mapped'");
    } finally {
      await h.close(ctx);
    }
  } finally {
    db.close();
  }
}
if (process.argv[2] === "child") await initialize(process.argv[3], process.argv[4]);
else {
  for (const stage of ["before", "awake", "execute", "claimed"])
    test(`SR01 ${stage}`, { timeout: 15000 }, (t) => probe(fixture(t).config.dir, stage));
  for (const point of ["mapping", "empty", "root", "submitted"])
    test(`SR03 ${point}`, { timeout: 20000 }, async (t) => {
      const dir = fixture(t).config.dir;
      const child = fork(new URL(import.meta.url), ["child", dir, point], {
        execArgv: [],
        windowsHide: true,
      });
      const [code, signal] = await once(child, "exit");
      assert(signal === "SIGKILL" || (process.platform === "win32" && code !== 0));
      assert.equal(readFileSync(join(dir, "cut"), "utf8"), point);
      await initialize(dir);
      await initialize(dir);
      const path = join(dir, "session.db");
      renameSync(path, `${path}.backup`);
      await assert.rejects(initialize(dir));
      assert(!existsSync(path));
      writeFileSync(path, "");
      await assert.rejects(initialize(dir));
      unlinkSync(path);
    });
}
