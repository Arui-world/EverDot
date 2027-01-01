import { createHmac, randomBytes } from "node:crypto";
import type { Hono } from "hono";
import { getGoal, sameGrant, currentAuthority } from "../../../packages/worker/src/goals.js";
import { goalView, prepareViews } from "../../../packages/worker/src/goal-results.js";
import type { Control } from "./control.js";

function category(value: unknown, allowed: string[]) {
  if (value === null) return null;
  if (typeof value !== "string" || !allowed.includes(value)) throw Error("invalid audit state");
  return value;
}

// One owner, one private Goal, one in-memory response. Never project raw rows.
export function prepareExport(store: Control, id: string) {
  const { db, approvals } = store;
  if (!store.authorized() || store.browser || store.memory || !approvals) return;
  const proof = prepareViews(store, id, false).get(id);
  if (!proof) return;
  const authority = currentAuthority(db);
  const salt = randomBytes(32);
  function ref(type: string, value: unknown) {
    if (typeof value !== "string" || !value) throw Error("missing reference");
    return createHmac("sha256", salt).update(`${type}:${value}`).digest("hex").slice(0, 24);
  }
  return () =>
    store.write(() => {
      const goal = getGoal(db, id);
      if (
        !goal ||
        !store.authorized() ||
        authority !== currentAuthority(db) ||
        goal.authority !== authority ||
        goal.revision !== proof.revision
      )
        return;
      const view = goalView(store, goal, proof);
      if (!("integrity" in view) || !view.integrity || !view.steps.length) return;
      const identity = db.prepare("SELECT dot FROM binding WHERE session=?").get(store.session);
      const steps = view.steps.map((step) => {
        const event = String(step.event);
        if (!sameGrant(db, event)) throw Error("wrong scope");
        const card = approvals.byEvent(event);
        if (card && (card.authority !== authority || card.id !== step.approval))
          throw Error("wrong card");
        const runs = db
          .prepare("SELECT id FROM run WHERE event=? ORDER BY epoch")
          .all(event)
          .map((row) => ref("run", row.id));
        const delivery = db.prepare("SELECT state,session FROM outbox WHERE event=?").get(event);
        if (delivery && delivery.session !== store.session) throw Error("wrong recipient");
        const ordinal = Number(step.ordinal);
        if (!Number.isSafeInteger(ordinal) || ordinal < 1) throw Error("invalid step");
        return {
          ordinal,
          event: ref("event", event),
          runs,
          approval: card
            ? {
                id: ref("card", card.id),
                revision: card.revision,
                operation: ref("operation", card.effectKey),
                decision: category(card.state, [
                  "pending",
                  "consumed",
                  "approved",
                  "denied",
                  "expired",
                  "invalidated",
                  "revoked",
                ]),
                effect: category(card.status, [
                  "ready",
                  "inflight",
                  "unknown",
                  "confirmed",
                  "closed",
                ]),
                evidence: step.evidence ? ref("object", step.evidence) : null,
              }
            : null,
          delivery: category(delivery?.state ?? null, [
            "awaiting",
            "delivered",
            "failed",
            "sending",
            "review",
          ]),
        };
      });
      const result = {
        schema: 1,
        session: ref("session", store.session),
        dot: ref("dot", identity?.dot),
        goal: ref("goal", goal.id),
        revision: goal.revision,
        steps,
      };
      const last = view.steps.at(-1);
      approvals.audit(String(last?.event), null, "user", "audit_export");
      if (!store.authorized() || currentAuthority(db) !== authority) throw Error("revoked");
      return result;
    });
}

export function installExport(app: Hono, store: Control) {
  app.post("/goals/:id/audit-export", async (c) => {
    const finish = prepareExport(store, c.req.param("id"));
    if (!finish) return c.body(null, 404);
    // Revalidate at release, after preparing the original evidence outside the transaction.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const data = finish();
    if (!data) return c.body(null, 403);
    c.header("Cache-Control", "no-store");
    return c.json(data);
  });
}
