import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";

// DatabaseSync blocks the test thread during busy_timeout. Release on a separate thread.
const db = new DatabaseSync(workerData.file);
try {
  db.exec("BEGIN IMMEDIATE");
  parentPort.postMessage("locked");
  await delay(workerData.ms);
  db.exec("ROLLBACK");
} finally {
  db.close();
}
