import { once } from "node:events";
import { openControl } from "../../dist/apps/server/src/control.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { dispatch, enqueue } from "../../dist/packages/worker/src/outbox.js";
const [{ config, point, clock }] = await once(process, "message");
const store = openControl(config);
const w = consumer(store, () => clock);
const job = w.claim();
function stop(stage) {
  if (stage === point) {
    process.send({ stage, id: job.id });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
    throw Error("missed kill");
  }
}
await execute(store, w, job, {
  respond: async () => {
    process.send({ stage: "called" });
    return "answer";
  },
  publish: (text) => {
    enqueue(store, job, text);
    stop("outbox-rollback");
  },
});
stop("queued");
dispatch(store, () => stop("visible-rollback"));
stop("visible");
throw Error("missed barrier");
