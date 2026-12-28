import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openControl } from "../../dist/apps/server/src/control.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { tick } from "../../dist/packages/worker/src/goals.js";
import { dispatch, enqueue } from "../../dist/packages/worker/src/outbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
process.once("message", async ({ config, point, now }) => {
  const s = openControl(config);
  if (point === "tick") {
    const n = tick(s, now);
    s.db.close();
    process.send(n);
    process.disconnect();
    return;
  }
  const w = consumer(s);
  const checkpoint = (name) => {
    if (name === point) {
      writeFileSync(join(config.dir, `at-${name}`), name);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
      throw Error("expected parent to interrupt");
    }
  };
  const j = w.claim();
  if (point === "contend") {
    s.db.close();
    process.send(j === null);
    process.disconnect();
    return;
  }
  await execute(s, w, j, {
    checkpoint,
    barrier: async (name) => checkpoint(name),
    publish: (text) => enqueue(s, j, text),
  });
  checkpoint("outbox");
  dispatch(s, () => checkpoint("visible"));
  checkpoint("delivered");
  throw Error("unreached barrier");
});
