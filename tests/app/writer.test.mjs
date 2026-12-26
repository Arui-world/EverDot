import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { fixture } from "./fixture.mjs";
import { openControl } from "../../dist/apps/server/src/control.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { inspectSession } from "../../dist/packages/runtime/src/session.js";
import { Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";

for (const mode of ["handoff", "kill", "closeFailure"])
  test(`AC03.2 Session isolation during ${mode}`, async (t) => {
    const { config, connections } = fixture(t);
    const store = openControl(config);
    connections.add(store.db);
    store.accept({ key: "a", text: "hello" });
    const w = consumer(store, () => 15100);
    const p = fork(new URL("./writer-child.mjs", import.meta.url), [], { execArgv: [] });
    const exit = once(p, "exit");
    async function send(data) {
      const reply = once(p, "message", { signal: AbortSignal.timeout(15000) });
      p.send(data);
      return (await reply)[0];
    }
    try {
      const barrier = await send({ config, mode });
      assert.equal(barrier.stage, "commit");
      const job = w.claim();
      const history = [];
      const open = Harness.open;
      t.mock.method(Harness, "open", async (storage, ...args) => {
        const h = await open(storage, ...args);
        const root = h.root.bind(h);
        h.root = async (...options) => {
          const conversation = await root(...options);
          const saved = await storage.submissionByRequest(conversation.id, job.id, ctx);
          const { items } = await conversation.entries({ order: "ascending" }, 100, undefined, ctx);
          history.push({ saved, items });
          return conversation;
        };
        return h;
      });
      assert.ok(w.current(job));
      assert.equal(await inspectSession(store, w, job), null);
      assert.equal(store.db.prepare("SELECT generation FROM writer").get().generation, 1);
      if (mode !== "kill") {
        const result = await send("continue");
        assert.equal(result.stage, mode === "handoff" ? "writer lost" : "close failed");
        assert.ok(result.commits > barrier.commits);
        if (mode === "closeFailure") assert.equal(await inspectSession(store, w, job), null);
      }
      if (mode !== "handoff") {
        p.kill("SIGKILL");
        assert.equal((await exit)[1], "SIGKILL");
      }
      const reopened = await inspectSession(store, w, job);
      assert.equal(reopened.generation, 2);
      assert.equal(history.length, 1);
      const { saved, items } = history[0];
      assert.equal(saved?.requestId, job.id);
      assert.equal(saved.status, mode === "kill" ? "placed" : "done");
      assert.equal(items.filter((e) => e.kind === "pi.user").length, 1);
      const input = items.find((e) => e.id === saved.entry).model[0].content;
      assert.equal(typeof input === "string" ? input : input[0].text, job.input);
      if (mode === "handoff") {
        assert.deepEqual(await send("late"), { stage: "late", rejected: true, added: 0 });
        assert.equal((await exit)[0], 0);
        await inspectSession(store, w, job);
        assert.deepEqual(history[1], history[0]);
      }
    } finally {
      if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
      await exit;
    }
  });

test("AC03.2 no bypass via copied claim or direct product imports", async (t) => {
  const { config, connections } = fixture(t);
  const store = openControl(config);
  connections.add(store.db);
  store.accept({ key: "x", text: "hello" });
  const w = consumer(store);
  const job = w.claim();
  await assert.rejects(inspectSession(store, { ...w, current: () => true }, job), /invalid claim/);
  await assert.rejects(inspectSession(store, w, { ...job }), /invalid claim/);
  assert.equal(store.db.prepare("SELECT count(*) n FROM writer").get().n, 0);
  for (const dir of ["packages", "apps"]) {
    for (const file of readdirSync(dir, { recursive: true })) {
      if (!file.endsWith(".ts") || file.startsWith("runtime/") || file.startsWith("runtime\\"))
        continue;
      assert.doesNotMatch(readFileSync(`${dir}/${file}`, "utf8"), /@earendil-works\/pi-durable/);
    }
  }
});
