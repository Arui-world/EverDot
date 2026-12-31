import { rebuild, checkBrowser, type BrowserProof } from "./browser-results.js";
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
import {
  getGoal,
  live,
  observe,
  sameGrant,
  scheduleNext,
  GoalEvidenceConflict,
  GoalInactive,
  type GoalRow,
} from "./goals.js";

function inputProof(store: Store, p: Progress, event: string, input: string) {
  if (p.spec.result !== "memory") return hash(input);
  if (!store.memory) throw new GoalEvidenceConflict("memory unavailable");
  return store.memory.checked(event, input);
}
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

// Only the control rows are read again inside the transaction. No file or Pi
// access is allowed there. Bind the result to the exact records and receipt.
type Evidence = { revision: number; sources: string; artifact?: string; browser?: BrowserProof };
export function verifyArtifact(store: Store, event: string, spec: GoalSpec) {
  if (store.db.isTransaction || !sameGrant(store.db, event)) throw Error("invalid evidence scope");
  const card = store.approvals?.byEvent(event);
  if (!card || store.approvals?.verify(card).text !== spec.text)
    throw new GoalEvidenceConflict("unverified artifact");
  return hash(JSON.stringify(card));
}
function prepareEvidence(store: Store, g: GoalRow): Evidence | undefined {
  if (store.db.isTransaction) throw Error("evidence inside transaction");
  try {
    const rows = records(store, g.id);
    if (store.browser)
      return {
        revision: g.revision,
        sources: hash(JSON.stringify(rows)),
        browser: rows.length ? rebuild(store, g, rows) : undefined,
      };
    for (const row of rows) store.verifyOriginal(row);
    const effect = store.db
      .prepare(`SELECT s.event FROM goal_step s JOIN intent i ON i.event=s.event
      JOIN effect x ON x.id=i.id WHERE s.goal=? AND x.status='confirmed'`)
      .get(g.id);
    const artifact = effect
      ? verifyArtifact(store, String(effect.event), JSON.parse(g.spec))
      : undefined;
    return { revision: g.revision, sources: hash(JSON.stringify(rows)), artifact };
  } catch {
    return undefined;
  }
}
export function prepareViews(store: Store, id: string | null, messages: boolean) {
  const result = new Map<string, Evidence | undefined>();
  if (!store.authorized()) return result;
  const scope = messages
    ? "EXISTS(SELECT 1 FROM goal_delivery d JOIN visible v ON v.event=d.event WHERE d.goal=g.id AND d.authority=g.authority AND (? IS NULL OR d.event=?))"
    : "(? IS NULL OR g.id=?)";
  const goals = store.db
    .prepare(`SELECT g.* FROM goal g JOIN installation i ON g.authority=i.authority
    JOIN binding b ON g.session=b.session AND g.dot=b.dot AND g.principal=b.principal AND g.chat=b.chat
    WHERE b.enabled=1 AND ${scope}`)
    .all(id, id) as GoalRow[];
  for (const g of goals) result.set(g.id, prepareEvidence(store, g));
  return result;
}
export function prepareDelivery(store: Store, event: string) {
  if (store.deviceMode) return;
  if (!store.authorized() || !sameGrant(store.db, event)) return;
  const g = store.db
    .prepare("SELECT g.* FROM goal g JOIN goal_step s ON s.goal=g.id WHERE s.event=?")
    .get(event) as GoalRow | undefined;
  if (g) return prepareEvidence(store, g);
}

// Read original Pi files outside the control transaction. Inside it, validate
// the same settled steps, model receipts, version and authority as delivery.
export function prepareMemorySources(store: Store, events: string[]) {
  const lookup = store.db.prepare(`SELECT g.* FROM goal g JOIN goal_step s ON s.goal=g.id
    WHERE s.event=?`);
  const prepared = new Map<string, Evidence | undefined>();
  for (const event of events) {
    const g = lookup.get(event) as GoalRow | undefined;
    if (!g) continue;
    if (!sameGrant(store.db, event)) return () => false;
    if (!prepared.has(g.id)) prepared.set(g.id, prepareEvidence(store, g));
  }
  return () => {
    if (!store.db.isTransaction) throw Error("missing source transaction");
    for (const [id, evidence] of prepared) {
      const g = getGoal(store.db, id);
      if (!g || !evidence) return false;
      const rows = records(store, id);
      if (
        !rows.length ||
        !sameGrant(store.db, String(rows[0]?.event)) ||
        rows.some((r) => r.eventState !== "done")
      )
        return false;
      try {
        checkedManifest(store, g, rows.length, evidence, rows);
      } catch {
        return false;
      }
    }
    return true;
  };
}

function checkedManifest(
  store: Store,
  g: GoalRow,
  expected: number,
  evidence?: Evidence,
  rows = records(store, g.id),
) {
  if (
    !evidence ||
    evidence.revision !== g.revision ||
    evidence.sources !== hash(JSON.stringify(rows))
  )
    throw new GoalEvidenceConflict("original evidence unavailable");
  if (store.browser) {
    if (rows.length !== expected) throw new GoalEvidenceConflict("missing browser evidence");
    return rows.length ? checkBrowser(store, g, rows, evidence.browser).manifest : "[]";
  }
  return manifest(store, g, expected, evidence.artifact, rows);
}
// Rebuild from the frozen definition and the ordered evidence. Do not use
// the model's text as the message to publish.
export function manifest(
  store: Store,
  g: GoalRow,
  expected: number,
  artifact?: string,
  items = records(store, g.id),
) {
  const spec = JSON.parse(g.spec) as GoalSpec;
  if (items.length !== expected || expected > spec.count)
    throw new GoalEvidenceConflict("incomplete progress");
  let previous: string | null = null,
    confirmation: string | null = null;
  const list = [];
  for (const [index, s] of items.entries()) {
    const p: Progress = { id: g.id, spec, ordinal: index + 1, previous, confirmation };
    const input = contextFor(p),
      text = answerFor(p, inputProof(store, p, String(s.event), input));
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
      throw new GoalEvidenceConflict("evidence mismatch");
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
        i.status !== "confirmed" ||
        artifact !== hash(JSON.stringify(i))
      )
        throw new GoalEvidenceConflict("unverified artifact");
      target = i.target;
    }
    list.push([s.ordinal, s.event, digest, confirmation, target]);
  }
  return JSON.stringify(list);
}

export function completionEvidence(
  store: Store,
  job: Claim,
  task: number,
  answer: number,
  record: string,
) {
  const g = job.goal && getGoal(store.db, job.goal.id);
  if (!store.browser || !g) throw Error("missing browser goal");
  const row = store.db
    .prepare(
      `SELECT s.*,e.input,e.created,e.submission,e.state AS eventState FROM goal_step s JOIN event e ON s.event=e.id WHERE e.id=?`,
    )
    .get(job.id);
  if (!row || row.record !== null) throw Error("wrong progress");
  return rebuild(store, g, [...records(store, g.id), { ...row, task, answer, record }], true);
}
export function finishGoal(
  store: Store,
  job: Claim,
  answer: number,
  task: number,
  text: string,
  publish: (result: string) => undefined,
  browser?: BrowserProof,
  artifact?: string,
) {
  const { db } = store,
    p = job.goal;
  const now = Date.now();
  if (!live(db, job, now)) throw new GoalInactive("stopped");
  if (
    !p ||
    !db.isTransaction ||
    job.input !== contextFor(p) ||
    (store.browser
      ? !browser?.previous
      : text !== answerFor(p, inputProof(store, p, job.id, job.input)))
  )
    throw new GoalEvidenceConflict("invalid completion");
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
    throw new GoalEvidenceConflict("unsettled");
  const s = db
    .prepare("SELECT s.due,e.submission FROM goal_step s JOIN event e ON e.id=s.event WHERE e.id=?")
    .get(job.id);
  if (!s?.submission) throw new GoalEvidenceConflict("missing submission");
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
      .run(answer, text, browser?.previous ?? digest, now, job.id).changes !== 1
  )
    throw new GoalEvidenceConflict("record conflict");
  if (store.browser) checkBrowser(store, g, records(store, g.id), browser);
  if (p.ordinal < p.spec.count) {
    if (!store.browser) manifest(store, g, p.ordinal);
    if (p.spec.confirmBetween) {
      db.prepare(
        "UPDATE goal SET state='waiting_input',todo=?,revision=revision+1,changed=? WHERE id=?",
      ).run(randomUUID(), now, p.id);
    } else scheduleNext(db, g, now);
    return;
  }
  const list = browser?.manifest ?? manifest(store, g, p.spec.count, artifact);
  const body = browser?.body ?? summary(p.spec);
  if (!live(db, job)) throw new GoalInactive("expired");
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
export function deliveryAllowed(store: Store, event: string, evidence?: Evidence) {
  const { db } = store;
  const d = db
    .prepare(
      `SELECT s.goal,d.goal AS destination,d.authority,d.manifest,d.digest,o.answer FROM goal_step s LEFT JOIN goal_delivery d ON d.event=s.event JOIN outbox o ON o.event=s.event WHERE s.event=?`,
    )
    .get(event);
  if (!d && !store.memory?.lostAuthority(event)) return true;
  let reason = "blocked_authority";
  try {
    const g = d && getGoal(db, String(d.goal));
    if (store.deviceMode) {
      if (
        d &&
        g &&
        g.authority === d.authority &&
        sameGrant(db, event) &&
        store.deviceDelivery?.(event)
      )
        return true;
    } else if (d && g && g.authority === d.authority && sameGrant(db, event)) {
      reason = "blocked_integrity";
      const spec = JSON.parse(g.spec) as GoalSpec;
      const list = checkedManifest(store, g, spec.count, evidence);
      if (
        g.state === "completed" &&
        d.destination === g.id &&
        d.manifest === list &&
        d.answer === (evidence?.browser?.body ?? summary(spec)) &&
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
export function goalView(store: Store, g: GoalRow, evidence?: Evidence) {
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
    const list = checkedManifest(store, g, g.state === "completed" ? spec.count : n, evidence);
    if (
      g.state === "completed" &&
      (!delivery ||
        delivery.authority !== g.authority ||
        delivery.event !== last?.event ||
        delivery.manifest !== list ||
        delivery.digest !== hash(JSON.stringify([delivery.answer, list])))
    )
      integrity = false;
    if (!store.browser && last?.evidence) {
      const card = store.approvals?.byEvent(String(last.event));
      if (!card || evidence?.artifact !== hash(JSON.stringify(card))) integrity = false;
    }
    if (delivery && delivery.answer !== (evidence?.browser?.body ?? summary(spec)))
      integrity = false;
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
    objects: integrity
      ? evidence?.browser?.objects.map((o) => ({
          key: o.key,
          type: o.type,
          period: o.period,
          digest: o.digest,
          length: o.length,
        }))
      : undefined,
    blocked:
      last?.modelState === "unknown" ||
      last?.modelState === "unpriced" ||
      last?.status === "review" ||
      last?.effect === "unknown" ||
      last?.effect === "inflight" ||
      !integrity,
    budget: {
      runs: budget(spec.maxRuns, g.runs),
      ...(store.browser
        ? {
            dispatch: budget(
              24,
              Number(
                db
                  .prepare("SELECT count(*) n FROM browser_attempt WHERE event=?")
                  .get(current?.event ?? null)?.n,
              ),
            ),
          }
        : {}),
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
      proposals: budget(
        spec.result === "private_text" || spec.result === "browser_register" ? 1 : 0,
        g.proposals,
      ),
    },
    attempts: delivery?.attempts,
    failures: delivery?.failures,
    delivered: delivery?.delivered,
    answer:
      integrity && delivery?.state === "delivered" && delivery.delivered ? delivery.answer : null,
  };
}
