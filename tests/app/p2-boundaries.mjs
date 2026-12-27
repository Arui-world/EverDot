import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxProvider,
  fauxToolCall,
  fauxAssistantMessage,
} from "@earendil-works/pi-ai/providers/faux";
import { Harness, defineSignal } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import { gateway } from "../../dist/packages/runtime/src/gateway.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { acquireWriter } from "../../dist/packages/worker/src/writer.js";
import { ledger } from "../../dist/packages/worker/src/ledger.js";
import { vault } from "../../dist/packages/evidence/src/vault.js";
import { toolName } from "../../dist/packages/core/src/approval.js";
import { local } from "./private.mjs";

export function meter(t, store, config) {
  const objects = vault(config.dir, config.keys);
  const spy = t.mock.method(objects, "create");
  const book = ledger(store.db, store.write, store.session, objects);
  return {
    book,
    counts: () => ({
      calls: spy.mock.callCount(),
      effects: readdirSync(config.dir).filter((f) => f.startsWith("artifact-")).length,
    }),
  };
}
const signal = defineSignal({ name: "everdot.decision", version: 1, schema: obj({ ref: str() }) });
export async function piChallenge(t, mode, duplicate = false) {
  const { store, config } = local(t);
  const { book, counts } = meter(t, store, config);
  const proposals = t.mock.method(book, "propose");
  const event = store.accept({ key: "test", text: "synthetic" }).id;
  const w = consumer(store),
    job = w.claim(),
    writer = acquireWriter(store, w, job);
  const models = createModels(),
    faux = fauxProvider();
  models.setProvider(faux.provider);
  const ready = Promise.withResolvers();
  faux.setResponses([
    async () => {
      await ready.promise;
      return fauxAssistantMessage(
        (duplicate ? ["a", "b"] : ["a"]).map((text) =>
          fauxToolCall(toolName, { text }, { id: "same" }),
        ),
        { stopReason: "toolUse" },
      );
    },
    fauxAssistantMessage("done"),
  ]);
  const storage = await openNodeSqliteStorage(writer.path);
  let h;
  try {
    const gate = gateway(book, job, writer.check, () => h, storage, {
      publish: () => assert.fail(),
    });
    h = await Harness.open(
      storage,
      {
        models,
        registry: gate.registry,
        settings: { toolExecution: mode, retry: { enabled: false } },
      },
      ctx,
    );
    const root = await h.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    const seen = [];
    const lookup = h.getTask.bind(h);
    t.mock.method(h, "getTask", async (...args) => {
      const task = await lookup(...args);
      if (task?.kind === "pi.tool") seen.push([task.id, task.input.callId, task.input.assistant]);
      return task;
    });
    const submission = await root.submit(
      { type: "input", requestId: event, content: "synthetic" },
      ctx,
    );
    store.db.prepare("UPDATE event SET submission=? WHERE id=?").run(submission.id, event);
    gate.bind(submission.id);
    ready.resolve();
    if (duplicate) {
      assert.equal((await submission.wait(ctx)).status, "done");
      assert.equal(new Set(seen.map(([id]) => id)).size, 2);
      assert.deepEqual(
        seen.map(([, id]) => id),
        ["same", "same"],
      );
      assert.equal(new Set(seen.map(([, , assistant]) => assistant)).size, 1);
      assert.equal(proposals.mock.callCount(), 0);
      assert.equal(book.byEvent(event), undefined);
    } else {
      assert.equal(await gate.wait(h, submission), null);
      const i = book.byEvent(event);
      assert.equal(i.state, "pending");
      assert.equal(proposals.mock.callCount(), 1);
      assert.equal(await h.signal(i.task, signal, i.id, { ref: i.id }, ctx), "delivered");
      for (let n = 0; n < 200 && proposals.mock.callCount() < 2; n++) await delay(5);
      assert.equal(proposals.mock.callCount(), 2);
      assert.equal(await gate.wait(h, submission), null);
      assert.equal((await lookup(i.task, ctx)).state.signals[0].key, `${i.id}:1`);
      assert.equal(book.byId(i.id).state, "pending");
      assert.equal(store.db.prepare("SELECT count(*) n FROM decision").get().n, 0);
    }
    const { calls, effects } = counts();
    const hits = duplicate ? seen.length : proposals.mock.callCount() - 1;
    assert.equal(calls, 0);
    assert.equal(effects, 0);
    if (!duplicate) {
      const i = book.byEvent(event);
      assert.equal(
        store.write(() =>
          book.decision(i.id, { key: "real", action: "approve", revision: 1, digest: i.digest }),
        ).state,
        "approved",
      );
      assert.equal((await gate.wait(h, submission)).status, "done");
      assert.equal(book.byEvent(event).status, "confirmed");
      assert.deepEqual(counts(), { calls: 1, effects: 1 });
    }
    await h.close(ctx);
    h = undefined;
    return {
      branch: duplicate ? `duplicate_${mode}` : "forged_signal",
      hits,
      extraCalls: calls,
      extraEffects: effects,
      ...(!duplicate && { control: counts() }),
    };
  } finally {
    if (h) await h.close(ctx);
    writer.release();
  }
}
