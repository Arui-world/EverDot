import { goalView } from "../../../packages/worker/src/goal-results.js";
import type { GoalRow } from "../../../packages/worker/src/goals.js";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { parseAction, parseGoal } from "../../../packages/core/src/goal.js";
import { command } from "../../../packages/worker/src/goals.js";
import type { Control } from "./control.js";

export function goalRoutes(app: Hono, store: Control, wake: () => void) {
  app.get("/goals/:id?", (c) =>
    store.write(() => {
      if (!store.authorized()) return c.json({ error: "denied" }, 401);
      const id = c.req.param("id") ?? null;
      const rows = store.db
        .prepare(`SELECT g.* FROM goal g JOIN binding b ON g.session=b.session AND g.dot=b.dot AND g.chat=b.chat AND g.principal=b.principal
 WHERE (? IS NULL OR g.id=?) ORDER BY g.created DESC,g.id`)
        .all(id, id) as GoalRow[];
      const goals = rows.map((g) => goalView(store, g));
      if (id !== null) return goals[0] ? c.json(goals[0]) : c.json({ error: "not_found" }, 404);
      const pending = store.db
        .prepare(
          `SELECT 1 FROM event e LEFT JOIN goal_step s ON e.id=s.event LEFT JOIN goal g ON g.id=s.goal WHERE e.state IN ('pending','claimed') AND (g.id IS NULL OR g.state IN ('running','ready')) LIMIT 1`,
        )
        .get();
      const active = store.db
        .prepare("SELECT 1 FROM inbox WHERE owner IS NOT NULL AND expires>?")
        .get(Date.now());
      const unresolved = store.db
        .prepare(
          `SELECT 1 FROM event WHERE state='review' UNION ALL SELECT 1 FROM effect WHERE status IN ('unknown','inflight') UNION ALL SELECT 1 FROM goal_request WHERE state IN ('unknown','unpriced') LIMIT 1`,
        )
        .get();
      const presence = active
        ? "active"
        : unresolved || goals.some((g) => "blocked" in g && g.blocked)
          ? "blocked"
          : pending
            ? "queued"
            : goals.some((g) => g.label === "等待" || g.label === "已暂停")
              ? "waiting"
              : goals.some((g) => g.state === "ready")
                ? "scheduled"
                : "idle";
      return c.json({ goals, presence, private: !!store.approvals });
    }),
  );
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
        const body = target ? parseAction(raw) : parseGoal(raw, !!store.approvals);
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
