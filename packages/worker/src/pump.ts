import { isolateBrowserStartup } from "./writer.js";
import { tick } from "./goals.js";
import { consumer, scanner, type Store, type Claim, type Consumer } from "./inbox.js";
import { dispatch, enqueue } from "./outbox.js";
import { diagnostic } from "./log.js";

type Execute = (
  store: Store,
  w: Consumer,
  job: Claim,
  options: { publish: (text: string) => undefined },
) => Promise<unknown>;

export function startWorker(store: Store, execute: Execute) {
  const w = consumer(store);
  let startup = true;
  const loop = scanner(async () => {
    if (startup && store.browser && !(await isolateBrowserStartup(store))) return;
    const complete = store.approvals?.reconcile(startup);
    if (complete !== false) startup = false;
    // Finish older deliveries even if the next Session cannot be opened.
    tick(store);
    dispatch(store);
    const job = w.claim();
    if (!job) return;
    const timer = setInterval(() => {
      try {
        if (!w.renew(job)) clearInterval(timer);
      } catch {
        clearInterval(timer);
        diagnostic(store, job.id, "renew_failed");
      }
    }, 5000);
    try {
      const completed = await execute(store, w, job, {
        publish: (text) => enqueue(store, job, text),
      });
      if (completed === true) {
        dispatch(store);
        loop.wake();
      }
    } finally {
      clearInterval(timer);
    }
  });
  return loop;
}
