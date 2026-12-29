import { nextCandidate, queueBlocked } from "../../../packages/worker/src/inbox.js";
import { goalView, prepareViews } from "../../../packages/worker/src/goal-results.js";
import type { GoalRow } from "../../../packages/worker/src/goals.js";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { parseBrowserGoal } from "../../../packages/core/src/browser.js";
import { browserEvidence } from "../../../packages/worker/src/browser-evidence.js";
import { parseAction, parseGoal } from "../../../packages/core/src/goal.js";
import { command } from "../../../packages/worker/src/goals.js";
import type { Control } from "./control.js";

export function goalRoutes(app: Hono, store: Control, wake: () => void) {
  app.get("/goals/:id?", (c) => {
    const id = c.req.param("id") ?? null;
    const evidence = prepareViews(store, id, false);
    return store.write(() => {
      if (!store.authorized()) return c.json({ error: "denied" }, 401);
      store.memory?.tick();
      const rows = store.db
        .prepare(`SELECT g.* FROM goal g JOIN binding b ON g.session=b.session AND g.dot=b.dot AND g.chat=b.chat AND g.principal=b.principal
 WHERE (? IS NULL OR g.id=?) ORDER BY g.created DESC,g.id`)
        .all(id, id) as GoalRow[];
      const goals = rows.map((g) => goalView(store, g, evidence.get(g.id)));
      if (id !== null) return goals[0] ? c.json(goals[0]) : c.json({ error: "not_found" }, 404);
      const candidate = nextCandidate(store);
      const waiting = store.db
        .prepare("SELECT 1 FROM approval WHERE state='pending' LIMIT 1")
        .get();
      const active = store.db
        .prepare("SELECT 1 FROM inbox WHERE owner IS NOT NULL AND expires>?")
        .get(Date.now());
      const unresolved = queueBlocked(store.db);
      const presence = active
        ? "active"
        : unresolved || goals.some((g) => "blocked" in g && g.blocked)
          ? "blocked"
          : candidate
            ? "queued"
            : waiting || goals.some((g) => g.label === "等待" || g.label === "已暂停")
              ? "waiting"
              : goals.some((g) => g.state === "ready")
                ? "scheduled"
                : "idle";
      return c.json({
        goals,
        presence,
        private: !!store.approvals && !store.browser && !store.memory,
        ...(store.memory ? { memory: true } : {}),
        ...(store.browser ? { browser: true } : {}),
      });
    });
  });
  if (store.browser)
    app.get("/goals/:id/objects/:key", (c) => {
      const id = c.req.param("id"),
        key = c.req.param("key");
      const proof = prepareViews(store, id, false).get(id);
      const object = proof?.browser?.objects.find((o) => o.key === key);
      if (!store.browser || !object) return c.json({ error: "not_found" }, 404);
      const check = () => {
        const row = store.db.prepare("SELECT * FROM goal WHERE id=?").get(id) as
          | GoalRow
          | undefined;
        if (!row || !store.authorized()) throw Error("unavailable");
        const view = goalView(store, row, proof);
        if (!("objects" in view) || !view.objects?.some((o) => o.key === key))
          throw Error("unavailable");
      };
      const bytes = browserEvidence(store, store.browser.vault).read(object, check);
      return store.write(() => {
        check();
        store.approvals?.audit(object.event, null, "user", "browser_object_read");
        return c.json({
          type: object.type,
          digest: object.digest,
          content: bytes.toString("base64"),
        });
      });
    });
  for (const path of ["/goals", "/goals/:id/actions"]) {
    app.post(
      path,
      bodyLimit({ maxSize: 128 * 1024, onError: (c) => c.json({ error: "too_large" }, 413) }),
      async (c) => {
        if (c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json")
          return c.json({ error: "invalid" }, 415);
        let raw: string;
        try {
          raw = new TextDecoder("utf-8", { fatal: true }).decode(await c.req.arrayBuffer());
        } catch {
          return c.json({ error: "invalid" }, 400);
        }
        const target = c.req.param("id");
        const body = target
          ? parseAction(raw)
          : store.browser
            ? parseBrowserGoal(raw)
            : parseGoal(raw, !!store.approvals && !store.memory, !!store.memory);
        if (!body) return c.json({ error: "invalid" }, 400);
        const result = command(store, body, target);
        if (result.status === 202)
          void Promise.resolve()
            .then(wake)
            .catch(() => console.warn("wake_failed"));
        return c.json(result, result.status as 200 | 202 | 400 | 401 | 404 | 409);
      },
    );
  }
}
