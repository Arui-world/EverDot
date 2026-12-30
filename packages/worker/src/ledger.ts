import type { Memory } from "../../memory/src/store.js";
import { memoryPolicy } from "../../core/src/memory.js";
import { browserPolicy } from "../../core/src/browser.js";
import { browserTool } from "../../core/src/approval.js";
import { approvedForm, terminal, permitFor, type SiteBinding } from "./browser-approval.js";
import { live, paused, sameGrant, stopGoal } from "./goals.js";
import { privateStep } from "../../core/src/goal.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type Decision,
  type Intent,
  type Source,
  deadline,
  decide,
  originalText,
  policy,
  recovery,
  snapshot,
  visibleText,
  bytes,
  toolName,
} from "../../core/src/approval.js";
import { hash, type Vault } from "../../evidence/src/vault.js";
import { conclusion } from "../../core/src/receipt.js";
import { isolatedCheck } from "./writer.js";
import type { Claim } from "./inbox.js";

type Card = Intent & {
  origin: string;
  digest: string;
  secret: string;
  revision: number;
  state: string;
  parked: number;
  status: string | null;
  version: number | null;
  result: string | null;
  claimed: number | null;
};
const query = `SELECT i.*,a.state,a.revision,a.parked,x.status,x.version,x.result,x.claimed
 FROM intent i JOIN approval a ON i.id=a.id LEFT JOIN effect x ON x.id=i.id`;
type Write = <T>(fn: () => T) => T;
export function ledger(
  db: DatabaseSync,
  write: Write,
  session: string,
  objects: Vault,
  site?: SiteBinding,
  memory?: Memory,
) {
  if (memory && site) throw Error("mixed policies");
  const mode = memory ? memoryPolicy : site ? browserPolicy : policy;
  const binding = db
    .prepare("SELECT principal,dot,chat FROM binding WHERE id=1 AND session=?")
    .get(session) as { principal: string; dot: string; chat: string };
  if (!binding || db.prepare("SELECT mode FROM installation").get()?.mode !== mode)
    throw Error("wrong instance");
  function valid(i: Card) {
    return (
      i.session === session &&
      i.dot === binding.dot &&
      i.chat === binding.chat &&
      i.principal === binding.principal
    );
  }
  function byId(id: string) {
    const i = db.prepare(`${query} WHERE i.id=?`).get(id) as Card | undefined;
    return i && valid(i) ? i : undefined;
  }
  function byEvent(event: string) {
    const i = db.prepare(`${query} WHERE i.event=?`).get(event) as Card | undefined;
    if (i && !valid(i)) throw Error("foreign intent");
    return i;
  }
  function audit(event: string, run: string | null, actor: string, kind: string) {
    if (!db.isTransaction) throw Error("audit outside transaction");
    if (
      db
        .prepare("INSERT INTO audit(event,run,actor,kind,at) VALUES(?,?,?,?,?)")
        .run(event, run, actor, kind, Date.now()).changes !== 1
    )
      throw Error("audit failure");
  }
  function clock() {
    const now = Date.now();
    if (
      !db.isTransaction ||
      db
        .prepare("UPDATE installation SET observed=? WHERE id=1 AND observed<=? AND mode=?")
        .run(now, now, mode).changes !== 1
    )
      throw Error("clock or policy changed");
    return now;
  }
  function authority() {
    return db.prepare("SELECT authority FROM installation WHERE id=1").get()?.authority as number;
  }
  function text(i: Card) {
    const value = objects.open("intent", i, i.secret);
    const raw = JSON.parse(value);
    const content = originalText({ text: raw.at(-4) });
    if (hash(value) !== i.digest || value !== snapshot(i, content, !!site, !!memory))
      throw Error("intent changed");
    return content;
  }
  function matches(i: Card, c: Source) {
    return (
      i.event === c.event &&
      i.submission === c.submission &&
      i.task === c.task &&
      i.assistant === c.assistant &&
      i.call === c.call &&
      text(i) === c.text
    );
  }
  function expire(i: Card, now: number) {
    if (
      (i.state === "pending" || i.state === "approved") &&
      (now >= i.expires || authority() !== i.authority)
    ) {
      db.prepare(
        "UPDATE approval SET state='expired',revision=revision+1 WHERE id=? AND revision=?",
      ).run(i.id, i.revision);
      db.prepare(
        "UPDATE effect SET status='closed',version=version+1 WHERE id=? AND status='ready'",
      ).run(i.id);
      audit(i.event, null, "system", "expired");
      return byId(i.id) as Card;
    }
    return i;
  }
  function propose(job: Claim, c: Source, check: () => void) {
    const verified = memory?.prepareCheck(job.id);
    return write(() => {
      check();
      const now = clock();
      if (
        job.id !== c.event ||
        db.prepare("SELECT submission FROM event WHERE id=?").get(c.event)?.submission !==
          c.submission
      )
        throw Error("submission mismatch");
      if (memory && (!memory.matches(job.id, c.text) || c.text !== job.input)) return null;
      if (site && (!job.goal || c.text !== approvedForm(db, job.id))) return null;
      const existing = byEvent(c.event);
      if (existing) {
        if (!matches(existing, c)) {
          audit(job.id, job.run, "runtime", "proposal_blocked");
          return null;
        }
        return expire(existing, now);
      }
      if (job.goal) {
        if (
          (site
            ? c.text !== approvedForm(db, job.id)
            : !privateStep(job.goal) || c.text !== job.goal.spec.text) ||
          !live(db, job, now)
        )
          return null;
        if (
          db
            .prepare(
              "UPDATE goal SET proposals=1,state='waiting_approval',changed=?,revision=revision+1 WHERE id=? AND proposals=0 AND state='running'",
            )
            .run(now, job.goal.id).changes !== 1
        )
          return null;
      }
      const expires = deadline(now, job.created);
      if (now >= expires) return null;
      const { text: value } = c;
      const i: Intent = {
        ...binding,
        event: c.event,
        submission: c.submission,
        assistant: c.assistant,
        call: c.call,
        task: c.task,
        id: randomUUID(),
        effectKey: randomUUID(),
        target: randomUUID(),
        created: now,
        expires,
        authority: authority(),
        session,
      };
      const encoded = snapshot(i, originalText({ text: value }), !!site, !!memory);
      const digest = hash(encoded);
      const secret = objects.seal("intent", { ...i, digest }, encoded);
      db.prepare(`INSERT INTO intent(id,event,origin,session,principal,dot,chat,authority,submission,task,assistant,call,target,effectKey,created,expires,digest,secret)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        i.id,
        i.event,
        job.run,
        session,
        i.principal,
        i.dot,
        i.chat,
        i.authority,
        c.submission,
        c.task,
        c.assistant,
        c.call,
        i.target,
        i.effectKey,
        now,
        expires,
        digest,
        secret,
      );
      const stale = memory && !memory.inspect(job.id, now, verified);
      db.prepare("INSERT INTO approval(id,state) VALUES(?,?)").run(
        i.id,
        stale ? "invalidated" : "pending",
      );
      audit(job.id, job.run, "runtime", stale ? "stale_memory_change" : "proposed");
      check();
      return byId(i.id);
    });
  }
  // Called exclusively inside the authenticated request transaction.
  function decision(id: string, d: Decision) {
    const card = byId(id);
    if (!card || !sameGrant(db, card.event)) return null;
    const now = clock(),
      i = expire(card, now);
    const prior = db.prepare("SELECT * FROM decision WHERE key=?").get(d.key);
    if (prior) {
      if (
        prior.id !== id ||
        prior.principal !== binding.principal ||
        prior.authority !== authority() ||
        prior.action !== d.action ||
        prior.digest !== d.digest ||
        prior.revision !== d.revision
      )
        return false;
      return { action: d.action, state: i.state, revision: i.revision, duplicate: true };
    }
    if (d.action === "reconcile") {
      if (i.status !== "unknown") return false;
      db.prepare("UPDATE effect SET checkRequested=1 WHERE id=?").run(id);
    } else {
      if (
        d.action === "approve" &&
        db
          .prepare(
            `SELECT 1 FROM goal_step s JOIN goal g ON g.id=s.goal WHERE s.event=? AND (g.state NOT IN ('waiting_approval','running') OR s.deadline<=?)`,
          )
          .get(i.event, now)
      )
        return false;
      if (memory && d.action === "approve" && memory.inspect(i.event, now)?.reference !== text(i))
        return false;
      const next = decide(i.state, d.action);
      if (
        !next ||
        d.revision !== i.revision ||
        d.digest !== i.digest ||
        i.authority !== authority()
      )
        return false;
      text(i);
      if (
        db
          .prepare("UPDATE approval SET state=?,revision=revision+1 WHERE id=? AND revision=?")
          .run(next, id, d.revision).changes !== 1
      )
        throw Error("decision conflict");
      if (next === "approved") {
        if (db.prepare("INSERT INTO effect(id,status) VALUES(?,'ready')").run(id).changes !== 1)
          throw Error("effect missing");
      }
      if (
        next === "revoked" &&
        db
          .prepare(
            "UPDATE effect SET status='closed',version=version+1 WHERE id=? AND status='ready'",
          )
          .run(id).changes !== 1
      )
        throw Error("revoke conflict");
    }
    const inserted = db
      .prepare("INSERT INTO decision VALUES(?,?,?,?,?,?,?,?)")
      .run(d.key, id, binding.principal, authority(), d.action, d.revision, d.digest, now);
    if (inserted.changes !== 1) throw Error("decision missing");
    audit(i.event, null, `user:${binding.principal}`, d.action);
    const latest = byId(id);
    return { action: d.action, state: latest?.state, revision: latest?.revision, duplicate: false };
  }
  function claim(job: Claim, c: Source, check: () => void, barrier?: (point: string) => void) {
    const verified = memory?.prepareCheck(job.id);
    return write(() => {
      check();
      const now = clock(),
        existing = byEvent(job.id);
      if (!existing) return null;
      audit(job.id, job.run, "runtime", "execute_entered");
      if (!matches(existing, c)) return null;
      if (!db.prepare("SELECT 1 FROM event WHERE id=? AND submission=?").get(job.id, c.submission))
        return null;
      const i = expire(existing, now);
      if (memory && !memory.matches(job.id, c.text)) return null;
      if (
        memory &&
        i.state === "approved" &&
        i.status === "ready" &&
        !memory.inspect(job.id, now, verified)
      ) {
        db.prepare("UPDATE approval SET state='invalidated',revision=revision+1 WHERE id=?").run(
          i.id,
        );
        db.prepare("UPDATE effect SET status='closed',version=version+1 WHERE id=?").run(i.id);
        audit(job.id, job.run, "runtime", "stale_memory_change");
        return null;
      }
      const rule = recovery("L1", i.status ?? "");
      if (rule === "reuse") {
        verify(i);
        return { card: i, reused: true as const };
      }
      if (
        !live(db, job, now) ||
        (job.goal && (!privateStep(job.goal) || job.goal.spec.text !== c.text)) ||
        rule !== "check" ||
        !db
          .prepare(`SELECT 1 FROM decision WHERE id=? AND principal=? AND authority=? AND
           action='approve' AND revision=? AND digest=? AND at>=? AND at<?`)
          .get(i.id, i.principal, i.authority, i.revision - 1, i.digest, i.created, i.expires) ||
        i.state !== "approved" ||
        i.authority !== authority() ||
        now >= i.expires ||
        now >= job.created + 1800000
      )
        return null;
      if (
        db
          .prepare(
            "UPDATE effect SET status='inflight',version=version+1,run=?,claimed=? WHERE id=? AND status='ready'",
          )
          .run(job.run, now, i.id).changes !== 1
      )
        throw Error("already claimed");
      if (
        db
          .prepare(
            "UPDATE approval SET state='consumed',revision=revision+1 WHERE id=? AND state='approved'",
          )
          .run(i.id).changes !== 1
      )
        throw Error("approval changed");
      audit(job.id, job.run, "runtime", "claimed");
      check();
      const observed = clock();
      if (!live(db, job, observed) || observed >= i.expires) throw Error("approval expired");
      if (memory) {
        if (!verified) throw Error("missing memory check");
        barrier?.("memory_claim");
        const receipt = memory.apply(job.id, i.effectKey, observed, verified);
        const result = objects.seal("result", i, receipt);
        if (
          db
            .prepare(
              "UPDATE effect SET status='confirmed',result=?,version=version+1 WHERE id=? AND status='inflight'",
            )
            .run(result, i.id).changes !== 1
        )
          throw Error("memory effect conflict");
        audit(job.id, job.run, "runtime", "memory_confirmed");
        barrier?.("memory_effect");
        check();
        if (clock() >= i.expires) throw Error("expired");
        return { card: i, reused: true as const };
      }
      return { card: i, reused: false as const, observed };
    });
  }
  function browserApproval(job: Claim, c: Source, check: () => void) {
    check();
    const now = clock(),
      i = byEvent(job.id);
    if (
      !site ||
      !job.goal ||
      !i ||
      i.state !== "approved" ||
      i.status !== "ready" ||
      i.claimed !== null ||
      !matches(i, c) ||
      c.text !== approvedForm(db, job.id) ||
      i.authority !== authority() ||
      !live(db, job, now) ||
      !db
        .prepare(`SELECT 1 FROM decision WHERE id=? AND principal=? AND authority=? AND action='approve'
        AND revision=? AND digest=? AND at>=? AND at<?`)
        .get(i.id, i.principal, i.authority, i.revision - 1, i.digest, i.created, i.expires)
    )
      throw Error("inactive approval");
    return { i, now };
  }
  function ready(job: Claim, c: Source, check: () => void) {
    const { i, now } = browserApproval(job, c, check);
    if (now >= i.expires) throw Error("approval expired");
    return i;
  }
  function consume(job: Claim, c: Source, check: () => void, attempt: string, held: string) {
    const i = ready(job, c, check);
    const p = permitFor(db, i, attempt, c.text);
    const at = clock();
    if (
      at >= i.expires ||
      !live(db, job, at) ||
      db
        .prepare(`UPDATE browser_dispatch SET consumed=? WHERE attempt=? AND state='open' AND held=? AND effectKey=? AND consumed IS NULL
       AND EXISTS(SELECT 1 FROM browser_attempt t JOIN browser_action a ON a.id=t.action WHERE t.id=? AND t.run=?
       AND t.event=? AND t.expires>? AND a.name='submit' AND a.task=? AND a.call=?)`)
        .run(at, attempt, held, i.effectKey, attempt, job.run, job.id, at, i.task, i.call)
        .changes !== 1 ||
      db
        .prepare(
          "UPDATE effect SET status='inflight',version=version+1,run=?,claimed=? WHERE id=? AND status='ready'",
        )
        .run(job.run, at, i.id).changes !== 1 ||
      db
        .prepare(
          "UPDATE approval SET state='consumed',revision=revision+1 WHERE id=? AND state='approved'",
        )
        .run(i.id).changes !== 1
    )
      throw Error("stale browser attempt");
    db.prepare("INSERT INTO browser_claim VALUES(?,?,?,?)").run(
      i.id,
      attempt,
      JSON.stringify(p),
      at,
    );
    audit(job.id, job.run, "runtime", "claimed");
    check();
    if (clock() >= i.expires || !live(db, job)) throw Error("expired");
    return p;
  }
  function verify(i: Card) {
    if (memory) {
      const receipt = memory.receipt(i.event, i.effectKey);
      const value = text(i);
      if (
        !memory.matches(i.event, value) ||
        i.status !== "confirmed" ||
        !i.result ||
        objects.open("result", i, i.result) !== receipt
      )
        throw Error("memory receipt mismatch");
      return { text: value, proof: { bytes: bytes(receipt) } };
    }
    if (site) {
      const content = text(i),
        proof = terminal(db, site, i, content);
      if (
        i.status !== "confirmed" ||
        proof.state !== "confirmed" ||
        !i.result ||
        objects.open("result", i, i.result) !== JSON.stringify(proof)
      )
        throw Error("wrong receipt");
      return { text: content, proof: { ...proof, bytes: bytes(JSON.stringify(proof)) } };
    }
    const obj = objects.read(i);
    if (
      i.status !== "confirmed" ||
      !i.result ||
      objects.open("result", i, i.result) !== JSON.stringify(obj.proof) ||
      obj.text !== text(i)
    )
      throw Error("receipt mismatch");
    return obj;
  }
  function finish(i: Card, run: string | null, check: () => void) {
    let result: string | null = null;
    let outcome: string = "unknown";
    try {
      if (site) {
        const receipt = terminal(db, site, i, text(i));
        result = objects.seal("result", i, JSON.stringify(receipt));
        outcome = receipt.state;
      } else {
        const obj = objects.read(i);
        const proof = conclusion(i.effectKey, i.digest, {
          kind: "receipt",
          key: obj.proof.effectKey,
          digest: obj.proof.digest,
        });
        if (proof === "confirmed" && obj.text === text(i))
          result = objects.seal("result", i, JSON.stringify(obj.proof));
        if (result) outcome = "confirmed";
      }
    } catch {
      /* Missing and unverifiable receipts both leave the effect uncertain. */
    }
    const status = outcome;
    write(() => {
      check();
      if (
        db
          .prepare(
            "UPDATE effect SET status=?,result=?,version=version+1,checkRequested=0 WHERE id=? AND version=? AND status=?",
          )
          .run(status, result, i.id, i.version, i.status).changes !== 1
      )
        throw Error("stale result");
      if (site && status === "not_applied") {
        const row = db.prepare("SELECT goal FROM goal_step WHERE event=?").get(i.event);
        if (!row) throw Error("missing goal");
        stopGoal(db, String(row.goal), "station_refused", Date.now());
      }
      audit(
        i.event,
        run,
        run ? "runtime" : "system",
        site ? `activity:${status}` : `private_object:${status}`,
      );
      check();
    });
    return status;
  }
  function invoke(job: Claim, c: Source, check: () => void, barrier?: (point: string) => void) {
    if (site) return "blocked";
    const entry = claim(job, c, check, barrier);
    if (memory) {
      if (entry) barrier?.("memory_committed");
      return entry ? "confirmed" : "blocked";
    }
    if (!entry) return "blocked";
    if (entry.reused) return "confirmed";
    const i = entry.card;
    let lowerBound = entry.observed;
    function guard() {
      check();
      const row = db
        .prepare("SELECT observed,authority FROM installation WHERE id=1 AND mode=?")
        .get(policy);
      const now = Date.now();
      if (
        !row ||
        !live(db, job, now) ||
        row.authority !== i.authority ||
        !Number.isSafeInteger(now) ||
        now < lowerBound ||
        now < (row.observed as number) ||
        now >= i.expires
      )
        throw Error("lost permission");
      lowerBound = now;
    }
    barrier?.("claimed");
    guard();
    const content = text(i);
    barrier?.("invoke");
    guard();
    try {
      objects.create(i, content);
    } catch {
      /* Only a matching receipt can establish success. */
    }
    barrier?.("effect");
    const current = byId(i.id);
    if (!current || current.status !== "inflight") throw Error("lost attempt");
    const status = finish(current, job.run, check);
    barrier?.("receipt");
    return status;
  }
  function reconcile(startup = false) {
    if (memory)
      return !db.prepare("SELECT 1 FROM effect WHERE status IN ('inflight','unknown')").get();
    const candidates = db
      .prepare(`SELECT id FROM effect WHERE claimed IS NOT NULL AND
   (status='inflight' OR (status='unknown' AND (checkRequested=1 OR ?)))`)
      .all(Number(startup));
    let complete = true;
    for (const { id } of candidates) {
      const isolated = isolatedCheck(db, session, () => {
        const card = write(() => {
          const i = byId(String(id));
          if (!i || i.claimed === null || !["inflight", "unknown"].includes(i.status ?? "")) return;
          if (
            db
              .prepare(`UPDATE effect SET status='unknown',checkRequested=1,version=version+1
        WHERE id=? AND version=? AND (status='inflight' OR checkRequested=1 OR ?)`)
              .run(i.id, i.version, Number(startup)).changes !== 1
          )
            return;
          audit(i.event, null, "system", site ? "query_activity" : "query_private_object");
          return byId(i.id);
        });
        if (card) finish(card, null, () => {});
      });
      if (!isolated) complete = false;
    }
    return complete;
  }
  // All confirmed reads share the same proof and intent verification. Return a
  // redacted view on failure so the request transaction can commit its audit.
  function readCard(i: Card, actor: string, run: string | null = null, includeDetail = true) {
    const current = run === null && i.status !== "confirmed" ? expire(i, clock()) : i;
    let verified = null;
    if (current.status === "confirmed") {
      try {
        verified = verify(current);
      } catch {
        audit(i.event, run, actor, "integrity_error");
        return {
          integrityError: true,
          verified: null,
          detail: {
            id: i.id,
            event: i.event,
            state: i.state,
            revision: i.revision,
            effect: i.status,
            evidence: null,
            integrityError: true,
          },
        };
      }
    }
    return {
      integrityError: false,
      verified,
      detail: includeDetail ? detail(current, verified?.text ?? text(current)) : undefined,
    };
  }
  function detail(i: Card, content: string) {
    return {
      id: i.id,
      event: i.event,
      run: i.origin,
      principal: i.principal,
      dot: i.dot,
      session: i.session,
      tool: site ? browserTool : toolName,
      version: 1,
      scope: site ? "activity/register" : "private/create",
      target: i.target,
      text: content,
      escaped: visibleText(content),
      bytes: bytes(content),
      digest: i.digest,
      sha256: hash(content),
      created: i.created,
      expires: i.expires,
      revision: i.revision,
      state: i.state,
      effect: i.status,
      evidence: i.status === "confirmed" ? i.target : null,
    };
  }
  return {
    browser: !!site,
    memory,
    ready,
    expireReady(job: Claim, c: Source, check: () => void) {
      const { i, now } = browserApproval(job, c, check);
      if (now < i.expires || expire(i, now).status !== "closed")
        throw Error("approval not retired");
    },
    consume,
    lookup(job: Claim, check: () => void) {
      const i = byEvent(job.id);
      if (!site || !i || i.status !== "inflight") throw Error("wrong lookup");
      return finish(i, job.run, check);
    },
    isPaused: (job: Claim) => paused(db, job),
    byId,
    byEvent,
    decision,
    propose,
    invoke,
    reconcile,
    readCard,
    verify,
    audit,
  };
}
export type Ledger = ReturnType<typeof ledger>;
