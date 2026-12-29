import {
  browserManifest,
  type Period,
  type ActionRecord,
  type ObjectProof,
} from "../../core/src/browser-manifest.js";
import { plan, type BrowserGoal } from "../../core/src/browser.js";
import { contextFor } from "../../core/src/goal.js";
import { expectedRequest } from "../../browser/src/adapter.js";
import {
  operations,
  modelInput,
  pageBefore,
  parameters,
  urlAfter,
} from "../../browser/src/operations.js";
import { render } from "../../browser/src/template.js";
import { hash } from "../../evidence/src/vault.js";
import { checkedBytes } from "../../evidence/src/browser-content.js";
import { browserEvidence } from "./browser-evidence.js";
import { sameGrant, type GoalRow } from "./goals.js";
import type { Store } from "./inbox.js";

function valid(ok: unknown): asserts ok {
  if (!ok) throw Error("invalid browser results");
}
function sources(store: Store, event: string) {
  const { db } = store;
  return {
    period: db.prepare("SELECT definition FROM browser_period WHERE event=?").get(event)
      ?.definition,
    actions: db.prepare("SELECT * FROM browser_action WHERE event=? ORDER BY ordinal").all(event),
    attempts: db
      .prepare(`SELECT t.*,d.expected,d.held,d.effectKey,d.consumed,d.state,d.receipt,r.owner,r.epoch AS runEpoch
    FROM browser_attempt t JOIN run r ON r.id=t.run AND r.event=t.event
    LEFT JOIN browser_dispatch d ON d.attempt=t.id WHERE t.event=? ORDER BY t.seq`)
      .all(event),
    objects: db
      .prepare(
        `SELECT o.* FROM browser_object o JOIN browser_attempt t ON t.id=o.attempt WHERE t.event=? ORDER BY t.seq`,
      )
      .all(event),
    models: db
      .prepare("SELECT * FROM goal_request WHERE event=? AND state<>'void' ORDER BY id")
      .all(event),
    card: store.approvals?.byEvent(event),
    claim: db
      .prepare("SELECT b.* FROM browser_claim b JOIN intent i ON i.id=b.id WHERE i.event=?")
      .get(event),
    votes: db
      .prepare(
        "SELECT d.* FROM decision d JOIN intent i ON i.id=d.id WHERE i.event=? AND d.action='approve'",
      )
      .all(event),
  };
}
type Row = Record<string, unknown>;
function fingerprint(store: Store, rows: Row[]) {
  return hash(
    JSON.stringify(
      rows.map((r) => [
        r.event,
        r.submission,
        r.fileId,
        r.root,
        r.marker,
        r.input,
        r.answer,
        r.task,
        r.record,
        r.goal,
        r.ordinal,
        r.due,
        r.created,
        r.deadline,
        sources(store, String(r.event)),
      ]),
    ),
  );
}
export type BrowserProof = {
  revision: number;
  signature: string;
  manifest: string;
  body: string | null;
  previous: string | null;
  objects: ObjectProof[];
};
export function checkBrowser(store: Store, g: GoalRow, rows: Row[], proof?: BrowserProof) {
  valid(
    proof &&
      g.revision === proof.revision &&
      fingerprint(store, rows) === proof.signature &&
      store.authorized() &&
      rows.at(-1)?.digest === proof.previous,
  );
  return proof;
}
export function rebuild(store: Store, g: GoalRow, rows: Row[], finishing = false): BrowserProof {
  const binding = store.browser,
    book = store.approvals;
  valid(
    binding && book?.browser && !store.db.isTransaction && rows.length > 0 && store.authorized(),
  );
  const spec = JSON.parse(g.spec) as BrowserGoal;
  const signature = fingerprint(store, rows);
  const vault = browserEvidence(store, binding.vault);
  const dot = String(store.db.prepare("SELECT dot FROM binding WHERE id=1").get()?.dot);
  const def = { instance: binding.instance, authority: g.authority, dot, goal: g.id, spec };
  const periods: Period[] = [],
    objects: ObjectProof[] = [];
  let previous: string | null = null,
    ref: string | null = null;
  for (const [idx, row] of rows.entries()) {
    const period = idx + 1,
      event = String(row.event),
      steps = plan(spec, period),
      calls = operations(spec, period, event);
    const pending = finishing && period === rows.length;
    const input = contextFor({ id: g.id, spec, ordinal: period, confirmation: null, previous });
    valid(
      row.goal === g.id &&
        row.ordinal === period &&
        row.input === input &&
        sameGrant(store.db, event) &&
        (pending ? row.eventState === "claimed" : row.eventState === "done") &&
        row.record === JSON.stringify(["verified", event, period]) &&
        row.phase === "mapped",
    );
    const s = sources(store, event),
      c = JSON.parse(String(s.period)),
      page = render(c),
      conditions = hash(String(s.period));
    valid(
      c.activity === spec.activityId &&
        s.actions.length === steps.length &&
        s.models.length === calls.length + 1 &&
        s.models.every(
          (m, i) =>
            m.state === "settled" &&
            m.cost === 0 &&
            m.maximum === 0 &&
            m.digest === hash(modelInput(spec, c, i, period)) &&
            m.receipt === (calls[i]?.text ?? row.record),
        ),
    );
    const submission = Number(row.submission);
    store.verifyOriginal({
      ...row,
      browserCalls: calls.map((call, i) => ({
        ...call,
        task: s.actions[i]?.task,
        assistant: i === 6 ? s.card?.assistant : undefined,
      })),
    });
    valid(
      s.attempts.length <= 24 &&
        s.attempts.every(
          (t, i) =>
            t.seq === i + 1 &&
            t.runEpoch === t.epoch &&
            t.authority === g.authority &&
            s.actions.some((a) => t.action === a.id),
        ),
    );
    let approval: string | null = null,
      terminal: string | null = null;
    if (period === 2) {
      const i = s.card,
        d = s.votes[0];
      valid(
        i &&
          i.state === "consumed" &&
          i.status === "confirmed" &&
          i.authority === g.authority &&
          i.task === s.actions[6]?.task &&
          i.call === calls[6]?.id &&
          i.submission === submission &&
          s.votes.length === 1 &&
          d &&
          d.digest === i.digest &&
          d.authority === i.authority &&
          d.principal === i.principal &&
          d.revision === i.revision - 2 &&
          Number(d.at) >= i.created &&
          Number(d.at) < i.expires &&
          s.claim &&
          i.claimed &&
          i.claimed >= Number(d.at) &&
          i.claimed < i.expires,
      );
      const { proof } = book.verify(i);
      valid("ref" in proof && proof.ref);
      ref = proof.ref;
      approval = hash(JSON.stringify([i, d, s.claim]));
      terminal = hash(JSON.stringify(proof));
    } else valid(!s.card && !s.claim);
    let dom = "",
      lastExecution = "";
    const actions: ActionRecord[] = s.actions.map((a, index) => {
      const step = steps[index],
        op = calls[Math.min(index, 6)];
      valid(
        step &&
          op &&
          a.ordinal === index + 1 &&
          a.name === step &&
          a.call === op.id &&
          a.submission === submission &&
          a.parameters === parameters(spec, event, period, index) &&
          a.page === pageBefore(c, index) &&
          a.conditions === conditions &&
          (index < 7 || a.task === s.card?.task),
      );
      const attempts = s.attempts.filter((t) => t.action === a.id);
      const chosen = attempts.find((t) => t.state === "selected");
      valid(chosen && typeof chosen.receipt === "string");
      const [url, observed] = JSON.parse(chosen.receipt);
      valid(
        url === urlAfter(c, step) &&
          typeof observed === "string" &&
          /^[0-9a-f]{64}$/.test(observed),
      );
      if (index === 0 || index === 2) dom = observed;
      else if (step === "submit") valid(observed === terminal && chosen.id === s.claim?.attempt);
      else valid(observed === dom);
      if (index === 6) lastExecution = String(chosen.execution);
      if (index >= 7) valid(chosen.execution === lastExecution);
      const request = expectedRequest(step, spec),
        expected = request ? hash(JSON.stringify(request)) : null;
      const proof = attempts.map((t) => {
        valid(
          t.expected === expected &&
            t.effectKey === (step === "submit" ? s.card?.effectKey : null) &&
            (t.state === "selected" || t.state === "discarded") &&
            (t.consumed === null ||
              (request && t.held && Number(t.consumed) < Number(t.expires))) &&
            (t.state !== "selected" || !!request === !!t.consumed) &&
            (request || (!t.held && !t.consumed)) &&
            (step !== "submit" || !t.consumed || t.id === s.claim?.attempt),
        );
        if (t.held) {
          const [endpoint, sid, frame] = JSON.parse(String(t.context));
          const h = JSON.parse(String(t.held));
          valid(
            endpoint &&
              request &&
              h.digest ===
                hash(JSON.stringify(["held", t.id, sid, frame, h.network, h.request, ...request])),
          );
        }
        return {
          id: String(t.id),
          seq: Number(t.seq),
          status: t.state as "selected" | "discarded",
          proof: hash(JSON.stringify(t)),
        };
      });
      let object: ObjectProof | null = null;
      if (step === "download" || step === "capture") {
        const record = s.objects.find((o) => o.attempt === chosen.id);
        valid(record?.fileIdentity);
        const original = JSON.parse(String(record.source)).proof as ObjectProof;
        const data = vault.read(original, () => valid(sameGrant(store.db, event)));
        checkedBytes([data], page[step]);
        object = original;
        objects.push(original);
      }
      return {
        instance: binding.instance,
        authority: g.authority,
        dot,
        goal: g.id,
        version: 1,
        period,
        event,
        session: store.session,
        submission,
        task: Number(a.task),
        call: op.id,
        ordinal: index + 1,
        name: step,
        attempts: proof,
        parameters: String(a.parameters),
        before: String(a.page),
        after: observed,
        receipt: hash(chosen.receipt),
        outlet: request ? hash(JSON.stringify([chosen.held, chosen.consumed])) : null,
        object,
      };
    });
    valid(s.objects.filter((o) => o.fileIdentity).length === 2);
    periods.push({
      event,
      session: store.session,
      file: String(row.fileId),
      submission,
      task: Number(row.task),
      input: hash(input),
      answerId: Number(row.answer),
      answer: hash(String(row.record)),
      previous,
      actions,
      conditions,
      approval,
      terminal,
    });
    previous = browserManifest(def, periods, hash, ref).previous;
    valid(pending || previous === row.digest);
  }
  const { manifest, body } = browserManifest(def, periods, hash, ref);
  valid(signature === fingerprint(store, rows));
  return { signature, revision: g.revision, manifest, body, previous, objects };
}
