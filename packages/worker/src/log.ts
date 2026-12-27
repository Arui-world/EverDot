import { logLimit, bytes } from "../../core/src/approval.js";
import type { Store } from "./inbox.js";

export function reserveLog(store: Store, event: string, size: number) {
  if (!Number.isSafeInteger(size) || size < 0) return false;
  return store.write(() => {
    const db = store.db;
    db.prepare("INSERT INTO diagnostic(event) VALUES(?) ON CONFLICT DO NOTHING").run(event);
    if (
      db
        .prepare("UPDATE diagnostic SET used=used+? WHERE event=? AND used<=?")
        .run(size, event, logLimit - size).changes === 1
    )
      return true;
    db.prepare("UPDATE diagnostic SET dropped=dropped+1,omitted=omitted+? WHERE event=?").run(
      size,
      event,
    );
    return false;
  });
}
export function diagnostic(
  store: Store,
  event: string,
  code: "session_report" | "session_close_failed" | "renew_failed" | "session_unavailable",
) {
  try {
    const line = `${JSON.stringify({ event, code })}\n`;
    if (reserveLog(store, event, bytes(line))) process.stderr.write(line);
  } catch {
    /* No unmetered fallback. */
  }
}
