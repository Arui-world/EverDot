import { randomUUID } from "node:crypto";
import {
  budget,
  states,
  answerFor,
  contextFor,
  privateStep,
  summary,
  type GoalSpec,
  type Progress,
} from "../../core/src/goal.js";
import { hash } from "../../evidence/src/vault.js";
import type { Claim, Store } from "./inbox.js";
import { getGoal, live, observe, sameGrant, scheduleNext, type GoalRow } from "./goals.js";

export function records(store: Store, id: string) {
  return store.db
    .prepare(`SELECT s.*,e.input,e.created,e.submission,e.task,e.state AS eventState,r.digest AS requestDigest, r.receipt AS response FROM goal_step s JOIN event e ON e.id=s.event
 LEFT JOIN goal_request r ON r.event=e.id AND r.state='settled' AND r.receipt=s.record
 WHERE s.goal=? AND s.record IS NOT NULL ORDER BY s.ordinal`)
    .all(id);
}
function proof(
  p: Progress,
  event: string,
  due: number,
  created: number,
  submission: number,
  task: number,
  answer: number,
  text: string,
) {
  return hash(
    JSON.stringify([1, p.id, p.ordinal, event, due, created, submission, task, answer, text]),
  );
}
// Rebuild from the frozen definition and the ordered evidence. Do not use
// the model's text as the message to publish.
export function manifest(store: Store, g: GoalRow, expected: number) {
  const spec = JSON.parse(g.spec) as GoalSpec;
  const items = records(store, g.id);
  if (items.length !== expected || expected > spec.count) throw Error("incomplete progress");
  let previous: string | null = null,
    confirmation: string | null = null;
  const list = [];
  for (const [index, s] of items.entries()) {
    const p: Progress = { id: g.id, spec, ordinal: index + 1, previous, confirmation };
    const input = contextFor(p),
      text = answerFor(p, hash(input));
    const digest = proof(
      p,
      String(s.event),
      Number(s.due),
      Number(s.created),
      Number(s.submission),
      Number(s.task),
      Number(s.answer),
      text,
    );
    if (
      !s.submission ||
      !s.task ||
      !s.answer ||
      ((p.ordinal < g.ordinal || g.state === "completed") && s.eventState !== "done") ||
      s.ordinal !== p.ordinal ||
      s.input !== input ||
      s.record !== text ||
      s.response !== text ||
      s.requestDigest !== hash(JSON.stringify([input, text])) ||
      s.digest !== digest ||
      (p.ordinal < spec.count &&
        spec.confirmBetween &&
        !s.confirmed &&
        (p.ordinal < g.ordinal || g.state === "completed")) ||
      s.phase !== "mapped"
    )
      throw Error("evidence mismatch");
    previous = digest;
    confirmation = s.confirmed as string | null;
    let target: string | null = null;
    if (privateStep(p)) {
      const i = store.approvals?.byEvent(String(s.event));
      if (
        !i ||
        i.authority !== g.authority ||
        i.state !== "consumed" ||
        i.submission !== s.submission ||
        !store.db
          .prepare(`SELECT 1 FROM decision WHERE id=? AND authority=? AND principal=? AND digest=?
          AND action='approve' AND at>=? AND at<? AND revision=?`)
          .get(i.id, g.authority, i.principal, i.digest, i.created, i.expires, i.revision - 2) ||
        store.approvals?.verify(i).text !== spec.text
      )
        throw Error("unverified artifact");
      target = i.target;
    }
    list.push([s.ordinal, s.event, digest, confirmation, target]);
  }
  return JSON.stringify(list);
}

export function finishGoal(
  store: Store,
  job: Claim,
  answer: number,
  task: number,
  text: string,
  publish: (result: string) => undefined,
) {
  const { db } = store,
    p = job.goal;
  const now = Date.now();
  if (
    !p ||
    !db.isTransaction ||
    !live(db, job, now) ||
    job.input !== contextFor(p) ||
    text !== answerFor(p, hash(job.input))
  )
    throw Error("invalid completion");
  observe(db, now);
  const g = getGoal(db, p.id);
  if (
    !g ||
    g.reserved !== 0 ||
    db
      .prepare("SELECT 1 FROM goal_request WHERE event=? AND state NOT IN ('settled','void')")
      .get(job.id) ||
    !db
      .prepare("SELECT 1 FROM goal_request WHERE event=? AND state='settled' AND receipt=?")
      .get(job.id, text)
  )
    throw Error("unsettled");
  const s = db
    .prepare("SELECT s.due,e.submission FROM goal_step s JOIN event e ON e.id=s.event WHERE e.id=?")
    .get(job.id);
  if (!s?.submission) throw Error("missing submission");
  const digest = proof(
    p,
    job.id,
    Number(s.due),
    job.created,
    Number(s.submission),
    task,
    answer,
    text,
  );
  if (
    db
      .prepare(
        "UPDATE goal_step SET answer=?,record=?,digest=?,finished=? WHERE event=? AND record IS NULL",
      )
      .run(answer, text, digest, now, job.id).changes !== 1
  )
    throw Error("record conflict");
  if (p.ordinal < p.spec.count) {
    manifest(store, g, p.ordinal);
    if (p.spec.confirmBetween) {
      db.prepare(
        "UPDATE goal SET state='waiting_input',todo=?,revision=revision+1,changed=? WHERE id=?",
      ).run(randomUUID(), now, p.id);
    } else scheduleNext(db, g, now);
    return;
  }
  const list = manifest(store, g, p.spec.count);
  const body = summary(p.spec);
  if (!live(db, job)) throw Error("expired");
  db.prepare("UPDATE goal SET state='completed',revision=revision+1,changed=? WHERE id=?").run(
    now,
    p.id,
  );
  publish(body);
  db.prepare("INSERT INTO goal_delivery VALUES(?,?,?,?,?)").run(
    job.id,
    p.id,
    g.authority,
    list,
    hash(JSON.stringify([body, list])),
  );
  db.prepare(
    "INSERT INTO audit(event,run,actor,kind,at) VALUES(?,?,'worker','goal_completed',?)",
  ).run(job.id, job.run, now);
}
export function deliveryAllowed(store: Store, event: string) {
  const { db } = store;
  const d = db
    .prepare(
      `SELECT s.goal,d.goal AS destination,d.authority,d.manifest,d.digest,o.answer FROM goal_step s LEFT JOIN goal_delivery d ON d.event=s.event JOIN outbox o ON o.event=s.event WHERE s.event=?`,
    )
    .get(event);
  if (!d) return true;
  let reason = "blocked_authority";
  try {
    const g = getGoal(db, String(d.goal));
    if (g && g.authority === d.authority && sameGrant(db, event)) {
      reason = "blocked_integrity";
      const spec = JSON.parse(g.spec) as GoalSpec;
      const list = manifest(store, g, spec.count);
      if (
        g.state === "completed" &&
        d.destination === g.id &&
        d.manifest === list &&
        d.answer === summary(spec) &&
        d.digest === hash(JSON.stringify([d.answer, list]))
      )
        return true;
    }
  } catch {
    reason = "blocked_integrity";
  }
  db.prepare("UPDATE outbox SET state=? WHERE event=? AND state='awaiting'").run(reason, event);
  db.prepare("UPDATE delivery SET state=?,finished=? WHERE event=? AND state='started'").run(
    reason,
    Date.now(),
    event,
  );
  db.prepare("INSERT INTO audit(event,actor,kind,at) VALUES(?,'system',?,?)").run(
    event,
    reason,
    Date.now(),
  );
  return false;
}
export function goalView(store: Store, g: GoalRow) {
  const { db } = store;
  const delivery = db
    .prepare(
      "SELECT d.event,o.state,o.attempts,o.failures,v.delivered,o.answer,d.manifest,d.digest,d.authority FROM goal_delivery d JOIN outbox o ON d.event=o.event LEFT JOIN visible v ON v.event=o.event WHERE d.goal=?",
    )
    .get(g.id);
  const state = {
    id: g.id,
    state: g.state,
    label: states[g.state],
    delivery: delivery?.state ?? null,
  };
  const scope = db
    .prepare("SELECT 1 FROM goal g,installation i WHERE g.id=? AND g.authority=i.authority")
    .get(g.id);
  if (!scope) return { ...state, restricted: true };
  const spec = JSON.parse(g.spec) as GoalSpec;
  const steps = db
    .prepare(`SELECT s.ordinal,s.due,s.event,s.record,s.deadline,s.started,s.finished,s.digest,s.confirmed,s.confirmedAt,s.answer,s.root,
 e.state AS status,e.created,e.task,e.error,i.id AS approval,a.state AS decision,i.expires,x.status AS effect,
 CASE WHEN x.status='confirmed' THEN i.target END AS evidence,
 (SELECT count(*) FROM goal_request r WHERE r.event=s.event AND r.state NOT IN ('void','reserved')) AS steps,
 (SELECT count(*) FROM goal_request r WHERE r.event=s.event AND r.state='reserved') AS pending,
 (SELECT state FROM goal_request r WHERE r.event=s.event ORDER BY id DESC LIMIT 1) AS modelState,
 (SELECT count(*) FROM run WHERE run.event=s.event) AS claims
 FROM goal_step s JOIN event e ON s.event=e.id LEFT JOIN intent i ON i.event=s.event LEFT JOIN approval a ON a.id=i.id
 LEFT JOIN effect x ON x.id=i.id WHERE s.goal=? ORDER BY s.ordinal`)
    .all(g.id);
  const last = steps.at(-1);
  const current = last?.ordinal === g.ordinal ? last : undefined;
  const n = steps.filter((s) => s.digest).length;
  let integrity = true;
  try {
    if (n < g.ordinal - 1 || (g.state === "waiting_input" && n !== g.ordinal))
      throw Error("missing record");
    const list = manifest(store, g, g.state === "completed" ? spec.count : n);
    if (
      g.state === "completed" &&
      (!delivery ||
        delivery.authority !== g.authority ||
        delivery.event !== last?.event ||
        delivery.manifest !== list ||
        delivery.digest !== hash(JSON.stringify([delivery.answer, list])))
    )
      integrity = false;
    if (last?.evidence) {
      const card = store.approvals?.byEvent(String(last.event));
      if (!card || store.approvals?.verify(card).text !== spec.text) integrity = false;
    }
    if (delivery && delivery.answer !== summary(spec)) integrity = false;
  } catch {
    integrity = false;
  }
  const active = !!db
    .prepare(
      "SELECT 1 FROM inbox b JOIN run r ON b.epoch=r.epoch AND b.owner=r.owner JOIN goal_step s ON s.event=r.event WHERE s.goal=? AND b.expires>?",
    )
    .get(g.id, Date.now());
  return {
    ...state,
    objective: spec.objective,
    revision: g.revision,
    reason: g.reason,
    created: g.created,
    changed: g.changed,
    active,
    integrity,
    ordinal: g.ordinal,
    count: spec.count,
    result: spec.result,
    confirmBetween: spec.confirmBetween,
    intervalMs: spec.intervalMs,
    due: g.due,
    todo: g.todo,
    steps: integrity ? steps : [],
    blocked:
      last?.modelState === "unknown" ||
      last?.modelState === "unpriced" ||
      last?.status === "review" ||
      last?.effect === "unknown" ||
      last?.effect === "inflight" ||
      !integrity,
    budget: {
      runs: budget(spec.maxRuns, g.runs),
      steps: budget(12, Number(current?.steps ?? 0), Number(current?.pending ?? 0)),
      timeMs: budget(
        1800000,
        current
          ? Math.min(
              1800000,
              Math.max(
                0,
                Number(
                  current.finished ??
                    (["cancelled", "stopped"].includes(g.state) ? g.changed : Date.now()),
                ) - Number(current.created),
              ),
            )
          : 0,
      ),
      cost: budget(spec.maxCostMicroCny, g.used, g.reserved),
      proposals: budget(spec.result === "private_text" ? 1 : 0, g.proposals),
    },
    attempts: delivery?.attempts,
    failures: delivery?.failures,
    delivered: delivery?.delivered,
    answer:
      integrity && delivery?.state === "delivered" && delivery.delivered ? delivery.answer : null,
  };
}
