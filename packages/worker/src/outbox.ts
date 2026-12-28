import { deliveryAllowed, prepareDelivery } from "./goal-results.js";
import type { Claim, Store } from "./inbox.js";

// The caller holds both leases and has started the control-plane settlement transaction.
export function enqueue(store: Store, job: Claim, answer: string): undefined {
  if (!store.db.isTransaction || !store.authorized()) throw Error("invalid settlement");
  store.db
    .prepare("INSERT INTO outbox(event,session,answer,created) VALUES(?,?,?,?)")
    .run(job.id, store.session, answer, Date.now());
}

// There is no network delivery. Visibility and acknowledgement share one commit.
// Interrupted attempts can be superseded atomically. A stale attempt cannot publish.
export function dispatch(store: Store, beforeVisible?: () => void, afterClaim?: () => void) {
  const { db, write, session, authorized } = store;
  if (!authorized()) return false;
  const head = () =>
    db
      .prepare(`SELECT o.event,o.attempts FROM outbox o JOIN event e ON e.id=o.event
     WHERE o.state='awaiting' AND o.session=? AND e.box=1 AND e.state='done' ORDER BY e.seq LIMIT 1`)
      .get(session);
  const candidate = head();
  if (!candidate) return false;
  const proof = prepareDelivery(store, String(candidate.event));
  const next = write(() => {
    if (!authorized()) return null;
    const row = head();
    if (!row || row.event !== candidate.event || row.attempts !== candidate.attempts) return null;
    const event = row.event as string;
    if (!deliveryAllowed(store, event, proof)) return null;
    const attempt = (row.attempts as number) + 1;
    db.prepare("UPDATE delivery SET state='interrupted' WHERE event=? AND state='started'").run(
      event,
    );
    db.prepare("UPDATE outbox SET attempts=? WHERE event=?").run(attempt, event);
    db.prepare("INSERT INTO delivery(event,attempt,state,started) VALUES(?,?,'started',?)").run(
      event,
      attempt,
      Date.now(),
    );
    return { event, attempt };
  });
  if (!next) return false;
  const { event, attempt } = next;
  afterClaim?.();
  function eligible() {
    return (
      authorized() &&
      !!db
        .prepare(
          "SELECT 1 FROM outbox WHERE event=? AND session=? AND attempts=? AND state='awaiting'",
        )
        .get(event, session, attempt)
    );
  }
  try {
    const current = prepareDelivery(store, event);
    return write(() => {
      if (!eligible() || !deliveryAllowed(store, event, current)) return false;
      db.prepare("INSERT INTO visible(event,delivered) VALUES(?,?)").run(event, Date.now());
      beforeVisible?.();
      if (!eligible() || !deliveryAllowed(store, event, current)) throw Error("delivery lost");
      db.prepare("UPDATE outbox SET state='delivered' WHERE event=?").run(event);
      db.prepare(
        "UPDATE delivery SET state='delivered',finished=? WHERE event=? AND attempt=?",
      ).run(Date.now(), event, attempt);
      return true;
    });
  } catch {
    // On a lost COMMIT acknowledgement the durable 'delivered' row wins.
    return write(() => {
      if (!eligible()) return false;
      db.prepare(
        `UPDATE outbox SET failures=failures+1,state=CASE WHEN failures>=2 THEN 'failed' ELSE 'awaiting' END WHERE event=?`,
      ).run(event);
      db.prepare("UPDATE delivery SET state='failed',finished=? WHERE event=? AND attempt=?").run(
        Date.now(),
        event,
        attempt,
      );
      return false;
    });
  }
}
