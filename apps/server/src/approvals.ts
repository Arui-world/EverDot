import { sameGrant } from "../../../packages/worker/src/goals.js";
import { timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Config, Control } from "./control.js";
import type { Decision } from "../../../packages/core/src/approval.js";

export function parse(raw: string, query: boolean): Decision | undefined {
  const body = JSON.parse(raw);
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  // This grammar only accepts a flat object of primitives. Count key tokens before
  // JSON.parse's last-key-wins semantics can hide duplicates (including escapes).
  const fields = query ? ["key"] : ["key", "action", "revision", "digest"];
  if (
    Object.keys(body).length !== fields.length ||
    fields.some((k) => !Object.hasOwn(body, k)) ||
    Array.from(raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:/g)).length !== fields.length ||
    typeof body.key !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(body.key)
  )
    return;
  if (query) return { key: body.key, action: "reconcile", revision: 0, digest: "" };
  if (
    !Number.isSafeInteger(body.revision) ||
    body.revision < 1 ||
    typeof body.digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(body.digest) ||
    !["approve", "deny", "revoke"].includes(body.action)
  )
    return;
  return body;
}
export function routes(app: Hono, s: Control, config: Config, wake: () => void) {
  const { db, approvals: book } = s;
  if (!book) throw Error("approval mode disabled");
  const audit = config.auditor ? { ...config.auditor } : null;
  const owner = config.token;
  if (
    audit &&
    (typeof audit.token !== "string" ||
      !/^[a-zA-Z0-9_-]{32,128}$/.test(audit.token) ||
      owner === audit.token ||
      !Number.isSafeInteger(audit.expires) ||
      audit.session !== s.session ||
      typeof audit.content !== "boolean")
  )
    throw Error("bad audit configuration");
  const auth = (c: Context, read = false) => {
    c.header("Cache-Control", "no-store");
    const value = Buffer.from(c.req.header("authorization") ?? "");
    const has = (token: string) => {
      const expected = Buffer.from(`Bearer ${token}`);
      return value.length === expected.length && timingSafeEqual(value, expected);
    };
    if (has(owner) && s.authorized()) return { actor: `user:${config.principal}`, content: true };
    if (
      read &&
      audit &&
      has(audit.token) &&
      Date.now() < audit.expires &&
      db
        .prepare(
          "SELECT 1 FROM binding WHERE session=? AND enabled=1 AND principal=? AND dot=? AND chat=?",
        )
        .get(s.session, config.principal, config.dot, config.chat)
    )
      return { actor: "auditor", content: !s.browser && audit.content };
    return null;
  };
  const denied = (c: Context) => c.json({ error: "denied" }, 401);
  const missing = (c: Context) => c.json({ error: "not_found" }, 404);
  if (s.memory) {
    for (const path of [
      "/messages/:id/approvals",
      "/approvals/:id",
      "/approvals/:id/decisions",
      "/approvals/:id/reconcile",
      "/evidence/:id",
    ]) {
      app.all(path, (c) =>
        s.write(() => {
          if (!auth(c, true)) return denied(c);
          s.memory?.tick();
          return missing(c);
        }),
      );
    }
  } else {
    app.get("/messages/:id/approvals", (c) =>
      s.write(() => {
        const access = auth(c);
        if (!access) return denied(c);
        const event = c.req.param("id");
        if (!db.prepare("SELECT 1 FROM event WHERE id=? AND box=1").get(event)) return missing(c);
        if (!sameGrant(db, event)) return missing(c);
        const card = book.byEvent(event);
        if (card) book.audit(event, null, access.actor, "view");
        return c.json(card ? [book.readCard(card, access.actor).detail] : []);
      }),
    );
    app.get("/approvals/:id", (c) =>
      s.write(() => {
        const access = auth(c);
        if (!access) return denied(c);
        const card = book.byId(c.req.param("id"));
        if (!card || !sameGrant(db, card.event)) return missing(c);
        book.audit(card.event, null, access.actor, "view");
        const link = db.prepare("SELECT goal,ordinal FROM goal_step WHERE event=?").get(card.event);
        return c.json({ ...book.readCard(card, access.actor).detail, ...link });
      }),
    );
    for (const operation of ["decisions", "reconcile"]) {
      app.post(
        `/approvals/:id/${operation}`,
        async (c, next) => {
          if (!auth(c)) return denied(c);
          await next();
        },
        bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: "too_large" }, 413) }),
        async (c) => {
          if (c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json")
            return c.json({ error: "invalid" }, 415);
          let d: Decision | undefined;
          try {
            d = parse(
              new TextDecoder("utf-8", { fatal: true }).decode(await c.req.arrayBuffer()),
              operation === "reconcile",
            );
          } catch {}
          if (!d) return c.json({ error: "invalid" }, 400);
          const decision = d;
          const result = s.write(() =>
            auth(c) ? book.decision(c.req.param("id") ?? "", decision) : undefined,
          );
          if (result === undefined) return denied(c);
          if (result === null) return missing(c);
          if (!result) return c.json({ error: "conflict" }, 409);
          if (!result.duplicate)
            void Promise.resolve()
              .then(wake)
              .catch(() => {});
          return c.json(result);
        },
      );
    }
  }
  app.get("/audit/runs/:id", (c) =>
    s.write(() => {
      const access = auth(c, true);
      if (!access) return denied(c);
      const run = c.req.param("id");
      const event = db.prepare("SELECT event FROM run WHERE id=?").get(run)?.event as
        | string
        | undefined;
      if (!event || !sameGrant(db, event)) return missing(c);
      const card = book.byEvent(event);
      book.audit(event, run, access.actor, "audit_read");
      const delivery = db.prepare("SELECT state,attempts FROM outbox WHERE event=?").get(event);
      if (s.memory) {
        s.memory.tick();
        return c.json({
          event,
          run,
          state: card?.state,
          at: card?.created,
          effect: card?.status,
          delivery,
        });
      }
      const view = card && book.readCard(card, access.actor, run, access.content);
      const verified = view?.verified;
      const history = db
        .prepare(`SELECT seq,run,actor,CASE WHEN kind GLOB 'migration:*' THEN 'migration' ELSE kind END AS kind,
          at FROM audit WHERE event=? ORDER BY seq`)
        .all(event);
      const generations = new Map<string, number[]>();
      for (const row of history) {
        if (row.actor !== "worker" || typeof row.run !== "string") continue;
        const match = /^writer_acquired:(\d+)$/.exec(String(row.kind));
        if (!match) continue;
        const list = generations.get(row.run) ?? [];
        list.push(Number(match[1]));
        generations.set(row.run, list);
      }
      if (!auth(c, true)) return denied(c);
      return c.json({
        event,
        session: s.session,
        dot: config.dot,
        runs: db
          .prepare("SELECT id,epoch,phase FROM run WHERE event=? ORDER BY epoch")
          .all(event)
          .map((row) => ({ ...row, writerGenerations: generations.get(String(row.id)) ?? [] })),
        attempts: db.prepare("SELECT run,state,reason FROM attempt WHERE event=?").all(event),
        approval: card
          ? {
              id: card.id,
              origin: card.origin,
              state: card.state,
              revision: card.revision,
              submission: card.submission,
              toolTask: card.task,
              parameters: card.id,
              effectKey: card.effectKey,
              effect: card.status,
              claimed: card.claimed,
              receipt: verified
                ? { reference: card.target, verified: true, bytes: verified.proof.bytes }
                : null,
              integrityError: view?.integrityError,
              detail: view?.integrityError ? undefined : view?.detail,
            }
          : null,
        decisions: db
          .prepare("SELECT principal,action,at,revision FROM decision WHERE id=?")
          .all(card?.id ?? ""),
        history,
        delivery: delivery ?? { state: "not_delivered" },
        deliveries: db
          .prepare(
            "SELECT attempt,state,started,finished FROM delivery WHERE event=? ORDER BY attempt",
          )
          .all(event),
        diagnostic: db
          .prepare("SELECT used,dropped,omitted FROM diagnostic WHERE event=?")
          .get(event),
      });
    }),
  );
  if (!s.memory)
    app.get("/evidence/:id", (c) =>
      s.write(() => {
        const access = auth(c, true);
        if (!access) return denied(c);
        const id = db.prepare("SELECT id FROM intent WHERE target=?").get(c.req.param("id"))?.id;
        const card = typeof id === "string" ? book.byId(id) : null;
        if (
          s.browser ||
          !card ||
          !sameGrant(db, card.event) ||
          card.status !== "confirmed" ||
          !access.content
        )
          return missing(c);
        const { verified: obj } = book.readCard(card, access.actor, null, false);
        if (!obj) return c.json({ error: "integrity_error" }, 503);
        book.audit(card.event, null, access.actor, "evidence_read");
        if (!auth(c, true)) return denied(c);
        return c.json(obj);
      }),
    );
}
