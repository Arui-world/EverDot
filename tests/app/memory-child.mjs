import { openMemoryControl } from "../../dist/apps/server/src/control.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { enqueue, dispatch } from "../../dist/packages/worker/src/outbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
process.once("message", async ({ config, point, cmd }) => {
  const store = openMemoryControl(config);
  if (cmd) {
    const result = store.write(() => store.memory.submit("workspace", cmd));
    store.db.close();
    process.send(!!result);
    return;
  }
  const w = consumer(store),
    job = w.claim();
  const stop = (name) => {
    if (name !== point) return;
    process.send(name);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
    throw Error("missing termination");
  };
  await execute(store, w, job, { checkpoint: stop, publish: (text) => enqueue(store, job, text) });
  stop("outbox");
  dispatch(store, undefined, () => stop("delivery"));
  throw Error("unreached barrier");
});
