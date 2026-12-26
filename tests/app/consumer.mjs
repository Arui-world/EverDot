import { openControl } from "../../dist/apps/server/src/control.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
let db, worker, job, now, store;
process.on("message", ({ op, config, time }) => {
  now = time;
  if (op === "open") {
    store = openControl(config);
    db = store.db;
    worker = consumer(store, () => now);
    process.send("ready");
  } else if (op === "insert") {
    process.send(store.accept({ key: "hello", text: "hello" }).id);
  } else if (op === "claim") {
    job = worker.claim();
    process.send(job?.id ?? null);
  } else if (op === "renew") process.send(worker.renew(job));
  else if (op === "finish") process.send(worker.settle(job, "failed", "test", () => {}));
  else {
    db.close();
    process.disconnect();
  }
});
