import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  addTime,
  canAct,
  contextFor,
  duration,
  terminal,
  type Action,
  type State,
  type Progress,
  type GoalSpec,
} from "../../core/src/goal.js";
import type { Claim, Store } from "./inbox.js";
import { browserPolicy, canonicalBrowserGoal } from "../../core/src/browser.js";

export type GoalRow = {
  id: string;
  spec: string;
  state: State;
  revision: number;
  origin: State | null;
  generation: number;
  ordinal: number;
  due: number | null;
  todo: string | null;
  reason: string | null;
  runs: number;
  proposals: number;
  authority: number;
  created: number;
  changed: number;
  used: number;
  reserved: number;
};
export type Work = Progress & { generation: number; deadline: number; until: number };
export class GoalEvidenceConflict extends Error {}
export class GoalInactive extends Error {}
export function getGoal(db: DatabaseSync, id: string) {
  return db.prepare("SELECT * FROM goal WHERE id=?").get(id) as GoalRow | undefined;
}
export function currentAuthority(db: DatabaseSync) {
  return Number(db.prepare("SELECT authority FROM installation WHERE id=1").get()?.authority);
}
export function sameGrant(db: DatabaseSync, event: string) {
  return !db
    .prepare(`SELECT 1 FROM goal_step s JOIN goal g ON g.id=s.goal,installation i,binding b WHERE s.event=?
 AND (g.authority<>i.authority OR g.session<>b.session OR g.principal<>b.principal OR g.dot<>b.dot OR g.chat<>b.chat OR b.enabled=0)`)
    .get(event);
}
export function observe(db: DatabaseSync, now: number) {
  if (
    !db.isTransaction ||
    !Number.isSafeInteger(now) ||
    db.prepare("UPDATE installation SET observed=? WHERE id=1 AND observed<=?").run(now, now)
      .changes !== 1
  )
    throw Error("unsafe time");
}
export function stopGoal(db: DatabaseSync, id: string, reason: string, now: number) {
  db.prepare(`UPDATE goal SET state=?,reason=?,due=NULL,todo=NULL,generation=generation+1,revision=revision+1,changed=?
 WHERE id=? AND state NOT IN ('cancelled','completed','stopped')`).run(
    reason === "cancelled" ? "cancelled" : "stopped",
    reason,
    now,
    id,
  );
}
function progress(db: DatabaseSync, g: GoalRow, ordinal: number): Progress {
  const spec = JSON.parse(g.spec) as GoalSpec;
  const prev =
    ordinal === 1
      ? null
      : db
          .prepare("SELECT digest,confirmed FROM goal_step WHERE goal=? AND ordinal=?")
          .get(g.id, ordinal - 1);
  if (ordinal > 1 && (!prev?.digest || (spec.confirmBetween && !prev.confirmed)))
    throw Error("missing progress");
  return {
    id: g.id,
    spec: Object.freeze(spec),
    ordinal,
    previous: (prev?.digest as string) ?? null,
    confirmation: (prev?.confirmed as string) ?? null,
  };
}
export function scheduleNext(db: DatabaseSync, g: GoalRow, now: number) {
  const due = addTime(now, (JSON.parse(g.spec) as GoalSpec).intervalMs);
  if (due === null) {
    stopGoal(db, g.id, "time_overflow", now);
    return;
  }
  db.prepare(
    "UPDATE goal SET state='ready',todo=NULL,ordinal=ordinal+1,due=?,revision=revision+1,changed=? WHERE id=?",
  ).run(due, now, g.id);
}

export function command(store: Store, body: GoalSpec | Action, target?: string, at?: number) {
  const { db } = store;
  return store.write(() => {
    if (!store.authorized()) return { status: 401 };
    const now = at ?? Date.now();
    const auth = currentAuthority(db);
    const kind = "action" in body ? body.action : "create";
    if (!("action" in body)) {
      if (
        (body.result === "memory" && !store.memory) ||
        (store.memory && body.result === "private_text")
      )
        return { status: 400 };
      const browser =
        db.prepare("SELECT mode FROM installation WHERE id=1").get()?.mode === browserPolicy;
      if (body.result === "browser_read" || body.result === "browser_register") {
        if (!browser || !canonicalBrowserGoal(body)) return { status: 400 };
      } else if (browser) return { status: 400 };
    }
    const payload = JSON.stringify([target ?? null, body]);
    const old = db
      .prepare("SELECT * FROM goal_command WHERE authority=? AND kind=? AND key=?")
      .get(auth, kind, body.key);
    if (old && old.payload !== payload) return { status: 409 };
    const id = String(old?.goal ?? target ?? randomUUID());
    if (!old) {
      if ("action" in body) {
        const g = getGoal(db, id);
        if (!g || g.authority !== auth) return { status: 404 };
        if (g.revision !== body.revision || !canAct(g.state, body.action)) return { status: 409 };
        observe(db, now);
        const step = db
          .prepare("SELECT * FROM goal_step WHERE goal=? AND ordinal=?")
          .get(id, g.ordinal);
        if (step && !step.record && now >= Number(step.deadline)) stopGoal(db, id, "timeout", now);
        else if (body.action === "cancel") stopGoal(db, id, "cancelled", now);
        else if (body.action === "confirm") {
          if (
            !step?.record ||
            !g.todo ||
            body.todo !== g.todo ||
            body.digest !== step.digest ||
            body.ordinal !== g.ordinal
          )
            return { status: 409 };
          if (
            db
              .prepare(
                "UPDATE goal_step SET confirmed=?,confirmedAt=? WHERE event=? AND confirmed IS NULL",
              )
              .run(g.todo, now, String(step.event)).changes !== 1
          )
            throw Error("confirmation conflict");
          scheduleNext(db, g, now);
        } else if (body.action === "pause") {
          db.prepare(
            "UPDATE goal SET origin=state,state='paused',revision=revision+1,generation=generation+1,changed=? WHERE id=?",
          ).run(now, id);
        } else {
          if (!g.origin || terminal(g.origin)) throw Error("invalid origin");
          const card = step && store.approvals?.byEvent(String(step.event));
          if (card && ["pending", "approved"].includes(card.state) && now >= card.expires)
            stopGoal(db, id, "expired", now);
          else
            db.prepare(
              "UPDATE goal SET state=origin,origin=NULL,revision=revision+1,changed=? WHERE id=?",
            ).run(now, id);
        }
      } else {
        const due = body.firstDueAt ?? now;
        const total = (body.count - 1) * body.intervalMs + duration;
        if (
          !Number.isSafeInteger(total) ||
          addTime(Math.max(due, now), total) === null ||
          (body.result === "private_text" && !store.approvals)
        )
          return { status: 400 };
        observe(db, now);
        db.prepare(`INSERT INTO goal(id,session,principal,dot,chat,authority,spec,created,changed,state,due)
 SELECT ?,session,principal,dot,chat,?,?,?,?, 'ready',? FROM binding WHERE id=1 AND enabled=1`).run(
          id,
          auth,
          JSON.stringify(body),
          now,
          now,
          due,
        );
      }
      db.prepare("INSERT INTO goal_command VALUES(?,?,?,?,?,?,?)").run(
        auth,
        kind,
        body.key,
        payload,
        id,
        getGoal(db, id)?.revision ?? 0,
        now,
      );
    }
    const goal = getGoal(db, id);
    if (!goal || goal.authority !== auth) return { status: 404 };
    return {
      status: old ? 200 : 202,
      id,
      revision: goal.revision,
      receipt: old?.revision ?? goal.revision,
      state: goal.state,
      duplicate: !!old,
    };
  });
}

// Drain the due set in short transactions. Keep one cutoff for this scan,
// but start each event's budget at its actual admission time.
export function tick(store: Store, at?: number) {
  const { db } = store;
  if (
    !db
      .prepare("SELECT 1 FROM goal WHERE state NOT IN ('completed','cancelled','stopped') LIMIT 1")
      .get()
  )
    return 0;
  let count = 0;
  const batchSize = 100;
  let cutoff: number | undefined;
  for (;;) {
    const more = store.write(() => {
      if (!store.authorized()) return false;
      const now = at ?? Date.now();
      observe(db, now);
      if (cutoff === undefined) {
        cutoff = now;
        db.prepare(`UPDATE approval SET state='expired',revision=revision+1 WHERE state IN ('pending','approved') AND id IN
 (SELECT i.id FROM intent i JOIN goal_step s ON s.event=i.event WHERE i.expires<=?)`).run(now);
        db.exec(
          "UPDATE effect SET status='closed',version=version+1 WHERE status='ready' AND id IN (SELECT id FROM approval WHERE state='expired')",
        );
        for (const row of db
          .prepare(`SELECT s.goal FROM goal_step s JOIN goal g ON g.id=s.goal AND g.ordinal=s.ordinal
 WHERE s.record IS NULL AND s.deadline<=? AND g.state NOT IN ('completed','stopped','cancelled')`)
          .all(now))
          stopGoal(db, String(row.goal), "timeout", now);
      }
      const due = db
        .prepare(
          "SELECT * FROM goal WHERE state='ready' AND due<=? AND authority=? ORDER BY due,id LIMIT ?",
        )
        .all(cutoff, currentAuthority(db), batchSize) as GoalRow[];
      for (const g of due) {
        const spec = JSON.parse(g.spec) as GoalSpec;
        if (g.runs >= spec.maxRuns || g.ordinal > spec.count) {
          stopGoal(db, g.id, "runs", now);
          continue;
        }
        const deadline = addTime(now, duration);
        if (deadline === null) {
          stopGoal(db, g.id, "time_overflow", now);
          continue;
        }
        const event = randomUUID(),
          key = `goal/${g.id}/${String(g.ordinal).padStart(100, "0")}`;
        db.prepare("INSERT INTO event(box,id,client_key,input,created) VALUES(1,?,?,?,?)").run(
          event,
          key,
          contextFor(progress(db, g, g.ordinal)),
          now,
        );
        db.prepare("INSERT INTO goal_step(event,goal,ordinal,due,deadline) VALUES(?,?,?,?,?)").run(
          event,
          g.id,
          g.ordinal,
          g.due,
          deadline,
        );
        db.prepare("UPDATE goal SET due=NULL,revision=revision+1,changed=? WHERE id=?").run(
          now,
          g.id,
        );
        count++;
      }
      return due.length === batchSize;
    });
    if (!more) return count;
  }
}
export function claimGoal(
  db: DatabaseSync,
  session: string,
  event: string,
  now: number,
): Work | undefined {
  const s = db.prepare("SELECT * FROM goal_step WHERE event=?").get(event);
  if (!s) return;
  const g = getGoal(db, String(s.goal));
  if (
    !g ||
    g.ordinal !== s.ordinal ||
    !sameGrant(db, event) ||
    now >= Number(s.deadline) ||
    !["ready", "running", "waiting_approval"].includes(g.state)
  )
    throw Error("stale goal");
  observe(db, now);
  const p = progress(db, g, g.ordinal);
  if (s.phase === "pending") {
    if (g.runs >= p.spec.maxRuns || g.state !== "ready") throw Error("execution limit");
    const marker = JSON.stringify([session, event, g.id, 1, g.ordinal, randomUUID()]);
    db.prepare("UPDATE goal_step SET phase='allocated',marker=?,started=? WHERE event=?").run(
      marker,
      now,
      event,
    );
    db.prepare("UPDATE goal SET runs=runs+1 WHERE id=?").run(g.id);
  }
  if (g.state !== "running")
    db.prepare("UPDATE goal SET state='running',revision=revision+1,changed=? WHERE id=?").run(
      now,
      g.id,
    );
  return Object.freeze({
    ...p,
    generation: g.generation,
    deadline: Number(s.deadline),
    until: performance.now() + Number(s.deadline) - now,
  });
}
export function live(db: DatabaseSync, job: Claim, now = Date.now()) {
  const p = job.goal;
  if (!p) return true;
  return (
    now < p.deadline &&
    performance.now() < p.until &&
    sameGrant(db, job.id) &&
    !!db
      .prepare(`SELECT 1 FROM goal g JOIN goal_step s ON s.goal=g.id AND s.ordinal=g.ordinal,installation i
 WHERE g.id=? AND s.event=? AND g.generation=? AND g.state IN ('running','waiting_approval') AND i.observed<=? AND g.spec=?`)
      .get(p.id, job.id, p.generation, now, JSON.stringify(p.spec))
  );
}
export function paused(db: DatabaseSync, job: Claim) {
  const p = job.goal;
  if (!p) return false;
  const g = getGoal(db, p.id);
  return !!g && !terminal(g.state) && (g.state === "paused" || p.generation !== g.generation);
}
