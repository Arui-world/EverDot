import { consumer, scanner, type Store, type Claim, type Consumer } from "./inbox.js";
import { dispatch, enqueue } from "./outbox.js";

type Execute = (
  store: Store,
  w: Consumer,
  job: Claim,
  options: { publish: (text: string) => undefined },
) => Promise<unknown>;

export function startWorker(store: Store, execute: Execute) {
  const w = consumer(store);
  const loop = scanner(async () => {
    // Finish older deliveries even if the next Session cannot be opened.
    dispatch(store);
    const job = w.claim();
    if (!job) return;
    const timer = setInterval(() => {
      try {
        if (!w.renew(job)) clearInterval(timer);
      } catch {
        clearInterval(timer);
        console.warn("renew_failed");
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
