import type { DatabaseSync } from "node:sqlite";
import type { Intent } from "../../core/src/approval.js";
import {
  freezeForm,
  station,
  type Conditions,
  type Permit,
  type Registration,
} from "../../browser/src/station.js";
import { hash } from "../../evidence/src/vault.js";

export type SiteBinding = { site: string; current(): boolean };
export function approvedForm(db: DatabaseSync, event: string) {
  const row = db
    .prepare(`SELECT g.id,g.spec,p.definition,prior.digest FROM browser_period p
    JOIN goal_step s ON s.event=p.event JOIN goal g ON g.id=s.goal
    JOIN goal_step prior ON prior.goal=s.goal AND prior.ordinal=1
    JOIN browser_period old ON old.event=prior.event AND old.definition=p.definition
    WHERE s.ordinal=2 AND p.event=?`)
    .get(event);
  if (!row?.digest) throw Error("missing period");
  const spec = JSON.parse(String(row.spec)) as Registration;
  if (spec.result !== "browser_register") throw Error("wrong registration");
  const c = JSON.parse(String(row.definition)) as Conditions;
  const page = db
    .prepare(`SELECT a.ordinal,a.name,a.parameters,a.page,a.conditions,d.receipt,o.digest,o.fileIdentity
    FROM browser_action a JOIN browser_attempt t ON t.action=a.id JOIN browser_dispatch d ON d.attempt=t.id
    LEFT JOIN browser_object o ON o.attempt=t.id WHERE a.event=? AND a.ordinal<=6 AND d.state='selected' ORDER BY a.ordinal`)
    .all(event);
  if (
    page.length !== 6 ||
    page.some(
      (r, i) =>
        r.ordinal !== i + 1 ||
        r.conditions !== hash(String(row.definition)) ||
        !r.receipt ||
        (i >= 4 && (!r.fileIdentity || !r.digest)),
    )
  )
    throw Error("missing preview");
  const form = JSON.parse(freezeForm(spec, c));
  return JSON.stringify({
    ...form,
    goal: row.id,
    versionOfGoal: 1,
    period: 2,
    previous: row.digest,
    page: hash(JSON.stringify(page)),
    steps: ["alias", "slot", "Join"],
    bodyDigest: hash(form.body),
  });
}
export function permitFor(
  db: DatabaseSync,
  i: Intent & { digest: string },
  attempt: string,
  text: string,
): Permit {
  if (approvedForm(db, i.event) !== text) throw Error("changed approval");
  const form = JSON.parse(text);
  return {
    key: i.effectKey,
    site: form.site,
    attempt,
    intent: i.digest,
    conditions: form.conditions,
    version: form.version,
    activity: form.activity,
    subject: form.subject,
    body: form.body,
    dot: i.dot,
  };
}
export function terminal(
  db: DatabaseSync,
  site: SiteBinding,
  i: Intent & { digest: string; claimed: number | null },
  text: string,
) {
  const row = db
    .prepare(`SELECT b.* FROM browser_claim b JOIN browser_dispatch d ON d.attempt=b.attempt
    JOIN browser_attempt t ON t.id=d.attempt JOIN browser_action a ON a.id=t.action
    JOIN effect e ON e.id=b.id AND e.run=t.run AND e.claimed=b.at
    WHERE b.id=? AND a.name='submit' AND a.event=? AND d.held IS NOT NULL AND d.consumed=b.at`)
    .get(i.id, i.event);
  if (!site.current() || !row || !i.claimed || i.claimed !== row.at) throw Error("missing claim");
  const p = permitFor(db, i, String(row.attempt), text);
  if (JSON.stringify(p) !== row.permit) throw Error("wrong claim");
  const peer = station(site.site);
  try {
    const result = peer.lookup(p);
    if (!result || !site.current()) throw Error("unknown effect");
    return result;
  } finally {
    peer.close();
  }
}
