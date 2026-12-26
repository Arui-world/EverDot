import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";

import { openControl } from "../../dist/apps/server/src/control.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { inspectSession } from "../../dist/packages/runtime/src/session.js";
import { once } from "node:events";

const [{ config, mode }] = await once(process, "message");
const store = openControl(config);
const w = consumer(store, () => 100);
const job = w.claim();
const open = Harness.open;
let commits = 0,
  oldRoot;
Harness.open = async (storage, opts, context) => {
  const commit = storage.commit.bind(storage);
  let pause = false;
  storage.commit = async (...args) => {
    if (pause) {
      pause = false;
      process.send({ stage: "commit", commits });
      await once(process, "message");
    }
    const result = await commit(...args);
    commits++;
    return result;
  };
  const faux = fauxProvider();
  faux.setResponses([
    () => {
      pause = true;
      return fauxAssistantMessage("ok");
    },
  ]);
  opts.models.setProvider(faux.provider);
  const h = await open(storage, opts, context);
  const root = h.root.bind(h);
  h.root = async (...args) => {
    oldRoot = await root(...args);
    const request = await oldRoot.submit(
      { type: "input", requestId: job.id, content: job.input },
      ctx,
    );
    await request.wait(ctx);
    return oldRoot;
  };
  if (mode === "closeFailure")
    h.close = async () => {
      throw Error("close failed");
    };
  return h;
};
try {
  await inspectSession(store, w, job);
  process.send({ stage: "closed", commits });
} catch (e) {
  process.send({ stage: e.message, commits });
}
await once(process, "message");
const before = commits;
let rejected = false;
try {
  await oldRoot.submit({ type: "write", requestId: "late", entry: { kind: "test.marker" } }, ctx);
} catch {
  rejected = true;
}
process.send({ stage: "late", rejected, added: commits - before });
store.db.close();
process.disconnect();
