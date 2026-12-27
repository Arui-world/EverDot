import { writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { openControl } from "../../dist/apps/server/src/control.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { enqueue, dispatch } from "../../dist/packages/worker/src/outbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
process.once("message", async ({ config, point, event }) => {
  const store = openControl(config);
  const i = store.approvals.byEvent(event);
  const calls = join(config.dir, "calls");
  const checkpoint = (p) => {
    if (p === "invoke" || p === "generation") appendFileSync(calls, `${p}\n`);
    if (p !== point) return;
    writeFileSync(join(config.dir, "barrier"), point);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    throw Error("parent did not kill");
  };
  store.write(() =>
    store.approvals.decision(i.id, {
      action: "approve",
      revision: 1,
      digest: i.digest,
      key: "yes",
    }),
  );
  checkpoint("decision");
  const w = consumer(store),
    job = w.claim();
  await execute(store, w, job, { publish: (text) => enqueue(store, job, text), checkpoint });
  dispatch(store, () => checkpoint("visibility"));
  checkpoint("delivered");
  throw Error("unreached checkpoint");
});
