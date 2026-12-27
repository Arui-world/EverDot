import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import type { Ledger } from "./ledger.js";
export type Store = {
  approvals?: Ledger;
  db: DatabaseSync;
  session: string;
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
}>;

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
      const row = db
        .prepare(
          "SELECT id,input,state,submission,created FROM event WHERE box=1 AND state NOT IN ('done','failed') ORDER BY seq LIMIT 1",
        )
        .get();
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
        save();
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
