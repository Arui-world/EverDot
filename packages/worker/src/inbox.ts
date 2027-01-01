import { recoverRequests } from "./goal-billing.js";
import { isolatedCheck } from "./writer.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { claimGoal, GoalEvidenceConflict, GoalInactive, type Work } from "./goals.js";
import type { Ledger } from "./ledger.js";
export type Store = {
  deviceMode?: true;
  deviceDelivery?: (event: string) => boolean;
  memory?: import("../../memory/src/store.js").Memory;
  approvals?: Ledger;
  browser?: {
    instance: string;
    site: string;
    current(): boolean;
    vault: ReturnType<typeof import("../../evidence/src/browser-vault.js").browserVault>;
  };
  db: DatabaseSync;
  session: string;
  verifyOriginal(row: Record<string, unknown>): void;
  authorized(): boolean;
  write<T>(fn: () => T): T;
};
export type Claim = Readonly<{
  id: string;
  input: string;
  run: string;
  epoch: number;
  owner: string;
  submission: number | null;
  created: number;
  goal?: Work;
}>;

export function queueBlocked(db: DatabaseSync) {
  return !!db
    .prepare(`SELECT 1 FROM event WHERE state='review'
    UNION ALL SELECT 1 FROM effect WHERE status IN ('unknown','inflight')
    UNION ALL SELECT 1 FROM goal_request WHERE state IN ('unknown','unpriced') LIMIT 1`)
    .get();
}

// Preserve ordinary FIFO even when its head is awaiting a decision. Only
// safely parked Goals may be skipped. Presence uses the same selection rule.
export function nextCandidate(store: Store, clock = Date.now, exclude = "") {
  const { db } = store;
  const row = db
    .prepare(`SELECT e.id,e.input,e.state,e.submission,e.created,s.deadline,g.state AS goalState
      FROM event e LEFT JOIN goal_step s ON s.event=e.id LEFT JOIN goal g ON g.id=s.goal
      LEFT JOIN intent i ON i.event=e.id LEFT JOIN approval a ON a.id=i.id
      WHERE e.box=1 AND e.id<>? AND e.state NOT IN ('done','failed') AND
      (s.event IS NULL OR (g.state IN ('ready','running','waiting_approval') AND
       NOT (coalesce(a.parked,0)=1 AND a.state='pending') AND (?=0 OR g.state<>'waiting_approval')))
      ORDER BY (e.state='claimed') DESC,e.seq LIMIT 1`)
    .get(exclude, Number(!!store.deviceMode));
  if (!row || row.state === "review") return null;
  if (store.approvals) {
    const card = store.approvals.byEvent(row.id as string);
    if (
      card &&
      (card.status === "inflight" ||
        card.status === "unknown" ||
        (card.parked && card.state === "pending" && clock() < card.expires))
    )
      return null;
  }
  return row;
}

const owners = new WeakMap<object, Store>();
export function belongsTo(worker: Consumer, store: Store) {
  return owners.get(worker) === store;
}
export function consumer(store: Store, clock = Date.now, elapsed = () => performance.now()) {
  const { db, write } = store;
  const owner = randomUUID();
  const ttl = 15000;
  const deadlines = new WeakMap<Claim, number>();
  function claim(): Claim | null {
    return write(() => {
      if (!store.authorized()) return null;
      // An interrupted model call may belong to a paused or already cancelled
      // Goal. Classify it under host isolation before considering any other event.
      const interrupted = db
        .prepare(
          "SELECT distinct event FROM goal_request WHERE state IN ('reserved','armed','admitted','returned')",
        )
        .all();
      const abandoned = db
        .prepare(`SELECT 1 FROM event e JOIN goal_step s ON e.id=s.event JOIN goal g ON g.id=s.goal
       WHERE e.state='claimed' OR (e.state='pending' AND g.state IN ('stopped','cancelled')) LIMIT 1`)
        .get();
      if (interrupted.length || abandoned) {
        if (db.prepare("SELECT 1 FROM inbox WHERE owner IS NOT NULL AND expires>?").get(clock()))
          return null;
        if (
          !isolatedCheck(db, store.session, () => {
            for (const { event } of interrupted)
              if (!recoverRequests(store, String(event)))
                db.prepare("UPDATE event SET state='review',error='model_unknown' WHERE id=?").run(
                  String(event),
                );
            // The old host has closed. Only retire work with no outstanding effect.
            db.exec(`UPDATE event SET state='failed',error='goal_stopped'
           WHERE state IN ('pending','claimed') AND id IN
           (SELECT s.event FROM goal_step s JOIN goal g ON g.id=s.goal
            LEFT JOIN intent i ON i.event=s.event LEFT JOIN effect x ON x.id=i.id
            WHERE g.state IN ('stopped','cancelled') AND coalesce(x.status,'closed') NOT IN ('inflight','unknown')
            AND NOT EXISTS (SELECT 1 FROM goal_request r WHERE r.event=s.event AND r.state NOT IN ('void','settled')))`);
          })
        )
          return null;
      }
      if (queueBlocked(db)) return null;
      // Unclaimed maintenance has no Pi history. Previously claimed events
      // still need the session writer to retire a parked tool safely.
      let row = nextCandidate(store, clock);
      while (
        row?.state === "pending" &&
        row.submission === null &&
        store.memory?.lostAuthority(String(row.id))
      ) {
        if (
          !db
            .prepare(
              "UPDATE event SET state='failed',error='authority' WHERE id=? AND epoch IS NULL",
            )
            .run(String(row.id)).changes
        )
          break;
        row = nextCandidate(store, clock);
      }
      if (!row) return null;
      const until = elapsed() + ttl;
      const now = clock();
      const lease = db
        .prepare(
          "UPDATE inbox SET owner=?,epoch=epoch+1,expires=? WHERE box=1 AND expires<=? RETURNING epoch",
        )
        .get(owner, now + ttl, now);
      if (!lease) return null;
      const epoch = lease.epoch as number;
      const id = row.id as string;
      const goal = claimGoal(db, store.session, id, now);
      const run = randomUUID();
      if (
        db
          .prepare(
            "UPDATE event SET state='claimed',epoch=? WHERE id=? AND state IN ('claimed','pending')",
          )
          .run(epoch, id).changes !== 1
      )
        throw Error("claim failed");
      db.prepare("INSERT INTO run(id,event,owner,epoch,started) VALUES(?,?,?,?,?)").run(
        run,
        id,
        owner,
        epoch,
        now,
      );
      const job = Object.freeze({
        id,
        ...(goal ? { goal } : {}),
        input: row.input as string,
        run,
        owner,
        epoch,
        submission: row.submission as number | null,
        created: row.created as number,
      });
      deadlines.set(job, until);
      return job;
    });
  }
  function current(job: Claim) {
    const valid =
      elapsed() < (deadlines.get(job) ?? 0) &&
      job.owner === owner &&
      store.authorized() &&
      !!db
        .prepare(`
   SELECT 1 FROM inbox i JOIN event e ON e.box=i.box AND e.epoch=i.epoch
    JOIN run r ON r.event=e.id AND r.epoch=e.epoch
   WHERE i.box=1 AND i.owner=? AND i.epoch=? AND e.id=? AND e.input=? AND e.state='claimed' AND r.id=? AND i.expires>?
  `)
        .get(owner, job.epoch, job.id, job.input, job.run, clock());
    if (!valid) deadlines.delete(job);
    return valid;
  }
  function renew(job: Claim) {
    const until = elapsed() + ttl;
    const ok = write(() => {
      if (!current(job)) return false;
      const now = clock();
      return (
        db
          .prepare("UPDATE inbox SET expires=? WHERE owner=? AND epoch=? AND expires>?")
          .run(now + ttl, owner, job.epoch, now).changes === 1
      );
    });
    if (ok) deadlines.set(job, until);
    else deadlines.delete(job);
    return ok;
  }
  // Run the caller's synchronous writes and release the inbox in one short transaction.
  function settle(
    job: Claim,
    state: "done" | "failed" | "review" | "pending",
    error: string | null,
    save: () => void,
  ) {
    try {
      return write(() => {
        if (!current(job)) return false;
        if (state === "done" && store.memory?.lostAuthority(job.id)) {
          state = "failed";
          error = "authority";
        } else if (job.goal && state === "done") {
          // Keep ownership until the disposition and release commit together.
          // Roll back partial progress, without reusing a retired claim token.
          db.exec("SAVEPOINT goal_completion");
          try {
            save();
          } catch (cause) {
            if (!(cause instanceof GoalInactive || cause instanceof GoalEvidenceConflict))
              throw cause;
            db.exec("ROLLBACK TO goal_completion");
            state = cause instanceof GoalInactive ? "pending" : "review";
            error = state === "review" ? "evidence_conflict" : null;
          }
          db.exec("RELEASE goal_completion");
        } else save();
        if (!current(job)) throw Error("ownership lost");
        if (
          db
            .prepare("UPDATE event SET state=?,error=? WHERE id=? AND epoch=?")
            .run(state, error, job.id, job.epoch).changes !== 1 ||
          db
            .prepare(
              "UPDATE inbox SET owner=NULL,expires=0 WHERE box=1 AND epoch=? AND owner=? AND expires>?",
            )
            .run(job.epoch, owner, clock()).changes !== 1
        )
          throw Error("ownership lost");
        return true;
      });
    } finally {
      // Settlement consumes the token even if the final release rolls back.
      deadlines.delete(job);
    }
  }
  const worker = Object.freeze({ claim, current, renew, settle });
  owners.set(worker, store);
  return worker;
}
export type Consumer = ReturnType<typeof consumer>;

// Wake hints coalesce, but an arrival during the last scan schedules another pass.
export function scanner(pass: () => Promise<void>, interval = 1000) {
  let closed = false,
    requested = false,
    active: Promise<void> | undefined;
  function wake() {
    if (closed) return;
    requested = true;
    if (!active)
      active = Promise.resolve()
        .then(async () => {
          while (requested && !closed) {
            requested = false;
            try {
              await pass();
            } catch {
              console.warn("scan_failed");
            }
          }
        })
        .finally(() => {
          active = undefined;
          if (requested) wake();
        });
  }
  const timer = setInterval(wake, interval);
  timer.unref();
  wake();
  return {
    wake,
    async stop() {
      closed = true;
      clearInterval(timer);
      await active;
    },
  };
}
