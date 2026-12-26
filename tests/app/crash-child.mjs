import { once } from "node:events";
import { openControl } from "../../dist/apps/server/src/control.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
const [{ config, point, clock }] = await once(process, "message");
const store = openControl(config);
const w = consumer(store, () => clock);
const job = w.claim();
function hold(stage) {
  process.send({ stage, id: job.id });
  return new Promise(() => {});
}
await execute(store, w, job, {
  barrier: async (stage) => {
    if (stage === point) await hold(stage);
  },
  respond: async () => {
    process.send({ stage: "called" });
    if (point === "model") await hold(point);
    return "ok";
  },
  publish() {
    throw Error("barrier was not reached");
  },
});
throw Error("unexpected completion");
