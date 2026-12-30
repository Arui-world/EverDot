import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { hash, type Vault } from "../../evidence/src/vault.js";
import {
  type Domain,
  type Change,
  type Part,
  measure,
  assemble,
  fitsRules,
  memoryPolicy,
} from "../../core/src/memory.js";
import { search, terms } from "./search.js";
type Request = {
  event: string;
  domain: Domain;
  authority: number;
  key: string;
  note: string;
  revision: number;
  digest: string;
  secret: string;
  created: number;
};
type Note = Part & {
  observed: number;
  topic: string;
  category: string;
  source: string;
  expires?: number;
  reason: string;
  event: string;
  domain: Domain;
  status?: string;
};
type Rule = { event: string; note: string; revision: number; expires: number; state: string };
type Use = { event: string; authority: number; digest: string; secret: string; at: number };
type Receipt = {
  input: string;
  request: string;
  block: string;
  selected: Omit<Part, "text">[];
  hit?: Omit<Part, "text">;
  lines: number;
  bytes: number;
  omitted: number;
  generation: number;
  eligible: number;
};
const ref = ({ id, revision, rule, grant }: Part) => ({ id, revision, rule, grant });
const json = JSON.stringify;
type SourceCheck = (events: string[]) => boolean;
export function memory(
  db: DatabaseSync,
  objects: Vault,
  session: string,
  workspace: string,
  prepareSources: (events: string[]) => () => boolean,
) {
  const sql = (s: string) => db.prepare(s);
  const { dot, principal, chat } = sql("SELECT dot,principal,chat FROM binding").get() as Record<
    string,
    string
  > & { dot: string; principal: string; chat: string };
  const stamp = () =>
    sql("SELECT authority,generation,rules,observed FROM installation,memory_instance").get() as {
      authority: number;
      generation: number;
      rules: number;
      observed: number;
    };
  const change = (event: string) =>
    sql("SELECT * FROM memory_change WHERE event=?").get(event) as Request | undefined;
  function tick(restrict = false) {
    if (!db.isTransaction) throw Error("memory transaction required");
    const now = Date.now();
    const s = stamp();
    if (!Number.isSafeInteger(now) || now < s.observed) {
      if (restrict) return s.observed;
      throw Error("unsafe memory clock");
    }
    sql("UPDATE installation SET observed=?").run(now);
    return now;
  }
  function binding(event: string, digest: string, authority: number, target: string) {
    return {
      session,
      dot,
      event,
      id: workspace,
      effectKey: json([principal, chat, authority]),
      target,
      digest,
    };
  }
  const key = (r: Omit<Request, "secret">) =>
    binding(r.event, r.digest, r.authority, json([r.domain, r.note, r.revision, r.key, r.created]));
  function open(r: Request) {
    const raw = objects.open("memory", key(r), r.secret);
    if (hash(raw) !== r.digest) throw Error("memory mismatch");
    return JSON.parse(raw) as { command: Change; evidence: string[] };
  }
  function request(event: string) {
    const r = change(event);
    if (!r || r.authority !== stamp().authority) throw Error("invalid memory authority");
    return r;
  }
  function reference(r: Request) {
    return json([
      memoryPolicy,
      workspace,
      r.domain,
      r.event,
      r.note,
      r.revision,
      r.authority,
      r.digest,
    ]);
  }
  function source(id: string) {
    if (id === "owner") return "owner";
    const item = sql(`SELECT e.input,e.state,s.record,s.digest,g.authority FROM event e
 LEFT JOIN goal_step s ON s.event=e.id LEFT JOIN goal g ON g.id=s.goal
 WHERE e.id=? AND NOT EXISTS(SELECT 1 FROM memory_change WHERE event=e.id)`).get(id);
    if (
      !item ||
      item.state !== "done" ||
      (item.authority !== null &&
        (item.authority !== stamp().authority || !item.digest || !item.record))
    )
      return null;
    return hash(json([item.input, item.record, item.digest]));
  }
  function revision(id: string, n: number) {
    const row = sql("SELECT event FROM memory_revision WHERE id=? AND revision=?").get(id, n);
    const r = request(String(row?.event));
    const { command: c, evidence } = open(r);
    if (
      r.note !== id ||
      n !== r.revision + 1 ||
      !c.text ||
      !c.source ||
      !c.topic ||
      !c.category ||
      c.observed === undefined ||
      source(c.source) !== evidence[0]
    )
      throw Error("wrong revision");
    return {
      id,
      revision: n,
      text: c.text,
      observed: c.observed,
      category: c.category,
      source: c.source,
      topic: c.topic,
      reason: c.reason,
      expires: c.expires,
      event: r.event,
      domain: r.domain,
    };
  }
  const head = (id: string) =>
    sql("SELECT * FROM memory_head WHERE id=? AND authority=?").get(id, stamp().authority);
  function latest(id: string, n: number) {
    return sql(
      "SELECT * FROM memory_rule WHERE note=? AND revision=? ORDER BY seq DESC LIMIT 1",
    ).get(id, n) as Rule | undefined;
  }
  function current(id: string, now: number): Note | undefined {
    const h = head(id);
    if (!h || h.disabled) return;
    const v = revision(id, Number(h.revision));
    if (v.domain !== h.domain) throw Error("memory scope mismatch");
    if (v.expires !== undefined && v.expires <= now) return;
    const r = latest(id, v.revision);
    const status = r?.state === "active" && r.expires <= now ? "expired" : r?.state;
    return { ...v, status, rule: status === "active" ? r?.event : undefined };
  }
  function visible(domain: Domain, now: number, usage: "display" | "inject") {
    const list: Note[] = [];
    for (const h of sql(
      "SELECT id FROM memory_head WHERE domain=? AND authority=? AND disabled IS NULL",
    ).all(domain, stamp().authority)) {
      const n = current(String(h.id), now);
      if (
        !n ||
        (n.status &&
          n.status !== "active" &&
          n.status !== "demoted" &&
          !(usage === "display" && n.status === "expired"))
      )
        continue;
      list.push(n);
    }
    if (domain === "workspace") {
      const seen = new Set<string>();
      for (const row of sql(
        "SELECT * FROM memory_grant WHERE revoked IS NULL AND expires>? AND purpose IN (?, 'both') ORDER BY rowid DESC",
      ).all(now, usage)) {
        const n = current(String(row.note), now);
        if (!n || n.domain !== "personal" || n.revision !== row.revision || seen.has(n.id))
          continue;
        const grant = open(request(String(row.id))).command;
        if (
          grant.action !== "grant" ||
          grant.id !== n.id ||
          grant.purpose !== row.purpose ||
          grant.expires !== row.expires ||
          grant.expectedRevision !== n.revision
        )
          throw Error("grant mismatch");
        seen.add(n.id);
        list.push({ ...n, grant: String(row.id) });
      }
    }
    return list;
  }
  function rules(now: number) {
    const parts: Part[] = [];
    for (const r of sql(
      "SELECT * FROM memory_rule WHERE state='active' AND expires>? ORDER BY seq",
    ).all(now) as Rule[]) {
      const n = current(r.note, now);
      if (n?.revision !== r.revision || n.status !== "active") continue;
      const c = open(request(r.event)).command;
      if (
        !c.text ||
        !n.text.includes(c.text) ||
        c.expires !== r.expires ||
        c.id !== n.id ||
        c.expectedRevision !== n.revision
      )
        throw Error("rule mismatch");
      parts.push({ id: n.id, revision: n.revision, text: c.text, rule: r.event });
    }
    if (!fitsRules(parts)) throw Error("rules overflow");
    return parts;
  }
  function use(event: string) {
    const row = sql("SELECT * FROM memory_use WHERE event=? AND authority=?").get(
      event,
      stamp().authority,
    ) as Use | undefined;
    if (!row) return;
    const raw = objects.open(
      "usage",
      binding(event, row.digest, row.authority, `usage/${row.at}`),
      row.secret,
    );
    if (hash(raw) !== row.digest) throw Error("bad usage");
    return { ...(JSON.parse(raw) as Receipt), at: row.at, digest: row.digest };
  }
  function proof(c: Change) {
    if (c.source) {
      const value = source(c.source);
      return value ? [value] : [];
    }
    if (c.action !== "promote" && c.action !== "rollback") return [];
    const ids: string[] = [];
    for (const step of sql(
      "SELECT s.event FROM goal_step s JOIN event e ON s.event=e.id WHERE s.digest IS NOT NULL AND e.state='done' ORDER BY e.seq",
    ).all()) {
      const u = use(String(step.event));
      if (u?.hit && u.hit.id === c.id && u.hit.revision === c.expectedRevision)
        ids.push(String(step.event));
      if (ids.length === 2) break;
    }
    return ids;
  }
  function sources(c: Change, evidence: string[]) {
    if (c.source) return c.source === "owner" ? [] : [c.source];
    if (c.action !== "promote" && c.action !== "rollback") return [];
    const h = head(String(c.id));
    if (!h || h.domain !== "workspace" || h.disabled || h.revision !== c.expectedRevision)
      return [];
    const origin = revision(String(c.id), c.expectedRevision).source;
    return origin === "owner" ? evidence : [origin, ...evidence];
  }
  function prepareCheck(input: Change | string): SourceCheck {
    const r = typeof input === "string" ? change(input) : undefined;
    if (r && r.authority !== stamp().authority) return () => false;
    const changeData = r ? open(r) : undefined;
    const c = typeof input === "string" ? changeData?.command : input;
    if (!c) return () => false;
    const ids = sources(c, changeData?.evidence ?? proof(c));
    if (!ids.length) return (events) => !events.length;
    const check = prepareSources(ids);
    return (events) => json(events) === json(ids) && check();
  }
  function allowed(
    domain: Domain,
    c: Change,
    now: number,
    evidence: string[],
    event?: string,
    check?: SourceCheck,
  ) {
    if (
      (c.expires !== undefined && c.expires <= now) ||
      (c.observed !== undefined && c.observed > now) ||
      (c.source && !evidence.length)
    )
      return false;
    if (json(proof(c)) !== json(evidence)) return false;
    if (check && !check(sources(c, evidence))) return false;
    if (c.action === "create") return true;
    const id = String(c.id);
    if (c.action === "revoke")
      return (
        c.expectedRevision === 1 &&
        !!sql("SELECT 1 FROM memory_grant WHERE id=? AND revoked IS NULL").get(id) &&
        change(id)?.authority === stamp().authority
      );
    const h = head(id);
    if (!h || h.domain !== domain || h.revision !== c.expectedRevision || h.forgotten) return false;
    if (c.action === "forget")
      return event
        ? h.disabled === event
        : !h.disabled ||
            !!sql(
              `SELECT 1 FROM event e LEFT JOIN intent i ON i.event=e.id
               LEFT JOIN approval a ON a.id=i.id LEFT JOIN effect x ON x.id=i.id
               WHERE e.id=? AND ((e.state='failed' AND i.id IS NULL)
                 OR a.state IN ('expired','denied','revoked','invalidated'))
               AND (x.id IS NULL OR x.status='closed')
               AND NOT EXISTS(SELECT 1 FROM memory_effect m WHERE m.event=e.id)`,
            ).get(h.disabled);
    const n = current(id, now);
    if (!n) return false;
    if (c.action === "revise") return true;
    if (c.action === "grant") return n.domain === "personal";
    if (stamp().rules !== c.rules || domain !== "workspace") return false;
    if (c.action === "demote" || c.action === "withdraw") return n.status === "active";
    if (
      (n.status && n.status !== "demoted") ||
      !c.text ||
      !n.text.includes(c.text) ||
      evidence.length !== 2 ||
      !c.expires ||
      c.expires - now > 30 * 86400000 ||
      (n.expires !== undefined && c.expires > n.expires)
    )
      return false;
    const active = rules(now);
    if (c.action === "rollback") {
      const prior = sql(
        "SELECT * FROM memory_rule WHERE event=? AND note=? AND revision=? AND state='demoted' AND expires>?",
      ).get(String(c.previous), id, n.revision, now);
      if (
        !prior ||
        !active.some((x) => x.rule === c.replace) ||
        open(request(String(c.previous))).command.text !== c.text
      )
        return false;
    }
    return fitsRules([
      ...active.filter((x) => x.rule !== c.replace),
      { id, revision: n.revision, text: c.text, rule: event ?? "0".repeat(36) },
    ]);
  }
  function invalidate(id: string) {
    sql(`UPDATE approval SET state='invalidated',revision=revision+1 WHERE state IN ('pending','approved') AND id IN
 (SELECT i.id FROM intent i JOIN memory_change c ON c.event=i.event WHERE c.note=?)`).run(id);
    sql(
      "UPDATE effect SET status='closed',version=version+1 WHERE status='ready' AND id IN (SELECT id FROM approval WHERE state='invalidated')",
    ).run();
    sql("UPDATE memory_grant SET revoked='source' WHERE note=? AND revoked IS NULL").run(id);
    if (
      sql("UPDATE memory_rule SET state='source' WHERE note=? AND state='active'").run(id).changes
    )
      sql("UPDATE memory_instance SET rules=rules+1").run();
  }
  function submit(domain: Domain, c: Change, check: SourceCheck = (events) => !events.length) {
    const now = tick(c.action === "revoke" || c.action === "forget"),
      { authority } = stamp();
    const old = sql("SELECT * FROM memory_change WHERE authority=? AND domain=? AND key=?").get(
      authority,
      domain,
      c.key,
    ) as Request | undefined;
    if (old)
      return json(open(old).command) === json(c)
        ? { status: 200, event: old.event, id: old.note }
        : null;
    const evidence = proof(c);
    if (!allowed(domain, c, now, evidence, undefined, check)) return null;
    const event = randomUUID(),
      note = c.id ?? randomUUID(),
      raw = json({ command: c, evidence });
    const r = {
      event,
      domain,
      authority,
      key: c.key,
      note,
      revision: c.expectedRevision,
      created: now,
      digest: hash(raw),
    };
    const secret = objects.seal("memory", key(r), raw);
    sql("INSERT INTO memory_change VALUES(?,?,?,?,?,?,?,?,?)").run(
      event,
      domain,
      authority,
      c.key,
      note,
      c.expectedRevision,
      r.digest,
      secret,
      now,
    );
    if (c.action === "revoke") {
      sql("UPDATE memory_grant SET revoked=? WHERE id=? AND revoked IS NULL").run(event, note);
      sql("UPDATE memory_instance SET generation=generation+1").run();
      return { status: 200, event, id: note };
    }
    sql("INSERT INTO event(box,id,client_key,input,created) VALUES(1,?,?,?,?)").run(
      event,
      `memory/${event.repeat(4)}`,
      reference({ ...r, secret }),
      now,
    );
    if (c.action === "forget") {
      invalidate(note);
      sql("UPDATE memory_head SET disabled=? WHERE id=?").run(event, note);
      sql("UPDATE memory_instance SET generation=generation+1").run();
    }
    return { status: 202, event, id: note };
  }
  function inspect(event: string, now: number, check?: SourceCheck) {
    const r = request(event);
    const { command: c, evidence } = open(r);
    if (!allowed(r.domain, c, now, evidence, event, check)) return null;
    const old = c.action === "forget" ? undefined : current(r.note, now);
    return {
      domain: r.domain,
      note: r.note,
      workspace,
      principal,
      dot,
      command: c,
      ...(c.action === "forget" ? { impact: "批准后不可恢复。拒绝或超时仍保持禁用。" } : {}),
      evidence,
      old,
      reference: reference(r),
    };
  }
  function apply(event: string, effectKey: string, now: number, check: SourceCheck) {
    const details = inspect(event, now, check);
    if (!details) throw Error("stale memory change");
    const { command: c, note: id, domain } = details;
    const next = c.expectedRevision + 1;
    switch (c.action) {
      case "create":
      case "revise":
        if (c.action === "create")
          sql("INSERT INTO memory_head(id,domain,authority,revision) VALUES(?,?,?,1)").run(
            id,
            domain,
            stamp().authority,
          );
        else {
          if (
            sql(
              "UPDATE memory_head SET revision=? WHERE id=? AND revision=? AND disabled IS NULL",
            ).run(next, id, c.expectedRevision).changes !== 1
          )
            throw Error("revision conflict");
          invalidate(id);
        }
        sql("INSERT INTO memory_revision VALUES(?,?,?,?)").run(id, next, event, c.expires ?? null);
        break;
      case "forget":
        if (
          sql("UPDATE memory_head SET forgotten=1 WHERE id=? AND disabled=? AND forgotten=0").run(
            id,
            event,
          ).changes !== 1
        )
          throw Error("forget conflict");
        break;
      case "grant":
        sql("INSERT INTO memory_grant VALUES(?,?,?,?,?,NULL)").run(
          event,
          id,
          c.expectedRevision,
          String(c.purpose),
          Number(c.expires),
        );
        break;
      case "revoke":
        throw Error("not a tool");
      default:
        if (
          sql("UPDATE memory_instance SET rules=rules+1 WHERE rules=?").run(Number(c.rules))
            .changes !== 1
        )
          throw Error("rule conflict");
        if (
          c.action === "rollback" &&
          sql("UPDATE memory_rule SET state='replaced' WHERE event=? AND state='active'").run(
            String(c.replace),
          ).changes !== 1
        )
          throw Error("missing rule");
        if (c.action === "demote" || c.action === "withdraw") {
          if (
            sql(
              "UPDATE memory_rule SET state=? WHERE note=? AND revision=? AND state='active'",
            ).run(c.action === "demote" ? "demoted" : "withdrawn", id, c.expectedRevision)
              .changes !== 1
          )
            throw Error("missing rule");
        } else
          sql(
            "INSERT INTO memory_rule(event,note,revision,expires,state) VALUES(?,?,?,?,'active')",
          ).run(event, id, c.expectedRevision, Number(c.expires));
    }
    const receipt = hash(json([effectKey, details.reference, now]));
    sql("INSERT INTO memory_effect VALUES(?,?,?,?)").run(event, effectKey, now, receipt);
    sql("UPDATE memory_instance SET generation=generation+1").run();
    return receipt;
  }

  function prepare(objective: string, deadline: number) {
    const now = tick();
    const docs = visible("workspace", now, "inject"),
      fixed = rules(now);
    const generation = stamp().generation;
    const validUntil = Math.min(
      deadline,
      docs.reduce((min, d) => Math.min(min, d.expires ?? Infinity), Infinity),
      Number(
        sql("SELECT min(expires) t FROM memory_grant WHERE revoked IS NULL AND expires>?").get(now)
          ?.t ?? Infinity,
      ),
      Number(
        sql("SELECT min(expires) t FROM memory_rule WHERE state='active' AND expires>?").get(now)
          ?.t ?? Infinity,
      ),
    );
    return () => {
      const hits = search(docs, objective, 5, deadline);
      const payload = assemble(fixed, hits);
      const words = terms(objective);
      const hit = payload.selected.find((p) => [...terms(p.text)].some((w) => words.has(w)));
      const plan = {
        generation,
        block: hash(payload.block),
        selected: payload.selected.map(ref),
        hit: hit && ref(hit),
        eligible: docs.length,
        lines: payload.lines,
        bytes: payload.bytes,
        omitted: payload.omitted,
      };
      return { plan, block: payload.block, validUntil, parts: payload.selected, objective };
    };
  }
  function receive(
    event: string,
    input: string,
    prepared: ReturnType<ReturnType<typeof prepare>>,
    probe?: (s: string) => void,
  ) {
    const { plan, block, validUntil } = prepared;
    const now = tick();
    const { authority, generation } = stamp();
    if (now >= validUntil || generation !== plan.generation) return null;
    if (plan.lines > 200 || Buffer.byteLength(block) > 25000 || hash(block) !== plan.block)
      throw Error("selection expired");
    // Recompute from the exact delivered entries. A search candidate alone
    // is not evidence of receipt, and a rendered rule can be a shorter excerpt.
    const received = assemble([], prepared.parts);
    const words = terms(prepared.objective);
    const used = received.selected.find((p) => [...terms(p.text)].some((w) => words.has(w)));
    if (
      received.block !== block ||
      measure(block).lines !== plan.lines ||
      json(received.selected.map(ref)) !== json(plan.selected) ||
      json(used && ref(used)) !== json(plan.hit)
    )
      throw Error("wrong projection");
    const receipt = { ...plan, input: hash(input), request: hash(json([input, plan])) };
    const raw = json(receipt),
      digest = hash(raw);
    const secret = objects.seal("usage", binding(event, digest, authority, `usage/${now}`), raw);
    if (tick() >= validUntil) return null;
    probe?.(block);
    sql("INSERT INTO memory_use VALUES(?,?,?,?,?)").run(event, digest, secret, now, authority);
    return receipt.request;
  }
  function checked(event: string, input: string) {
    const u = use(event);
    if (!u || u.input !== hash(input)) throw Error("missing memory receipt");
    const { input: _, at: __, digest: ___, request, ...plan } = u;
    if (hash(json([input, plan])) !== request) throw Error("invalid memory receipt");
    return request;
  }
  function project(n: Note) {
    if (n.grant) return { id: n.id, revision: n.revision, text: n.text, shared: true };
    return { ...n, dot, principal };
  }
  function detail(domain: Domain, id: string, now: number) {
    const h = head(id);
    if (h?.domain === domain && !h.disabled) {
      const n = current(id, now);
      if (!n) return;
      const history = sql("SELECT revision FROM memory_revision WHERE id=? ORDER BY revision")
        .all(id)
        .map((x) => revision(id, Number(x.revision)))
        .map((v) =>
          v.expires !== undefined && v.expires <= now
            ? { revision: v.revision, expired: true }
            : { ...v, historical: v.revision !== n.revision },
        );
      const grants =
        domain === "personal"
          ? sql(
              "SELECT id,purpose,expires FROM memory_grant WHERE note=? AND revoked IS NULL AND expires>?",
            ).all(id, now)
          : undefined;
      return {
        ...project(n),
        history,
        grants,
        rules: domain === "workspace" ? stamp().rules : undefined,
      };
    }
    const n = visible(domain, now, "display").find((x) => x.id === id);
    return n && project(n);
  }
  return {
    workspace,
    stamp,
    change,
    lostAuthority(event: string) {
      const r = change(event);
      return !!r && r.authority !== stamp().authority;
    },
    tick,
    submit,
    prepareCheck,
    inspect,
    apply,
    visible,
    prepare,
    active(selection: ReturnType<ReturnType<typeof prepare>>) {
      return tick() < selection.validUntil && stamp().generation === selection.plan.generation;
    },
    receive,
    checked,
    use,
    project,
    detail,
    matches(event: string, value: string) {
      const r = request(event);
      open(r);
      return reference(r) === value;
    },
    receipt(event: string, effectKey: string) {
      const x = sql("SELECT * FROM memory_effect WHERE event=? AND effectKey=?").get(
        event,
        effectKey,
      );
      const r = change(event);
      if (!x || !r || x.receipt !== hash(json([effectKey, reference(r), x.at])))
        throw Error("invalid effect");
      open(r);
      return String(x.receipt);
    },
  };
}
export type Memory = ReturnType<typeof memory>;
