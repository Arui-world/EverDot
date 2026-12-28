import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { parseMessage, type Message } from "../../core/src/message.js";

type Inbox = {
  accept(message: Message): { kind: "conflict" | "new" | "duplicate" } | null;
  read(id?: string): unknown[] | null;
  authorized(): boolean;
};

export function privateApi(
  inbox: Inbox,
  token: string,
  wake: () => void,
  approvals?: (app: Hono) => void,
  protectedRoutes?: (app: Hono) => void,
) {
  const expected = Buffer.from(`Bearer ${token}`);
  const app = new Hono();
  app.onError((_, c) => c.json({ error: "unavailable" }, 503));
  approvals?.(app);
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const raw = Buffer.from(c.req.header("authorization") ?? "");
    if (raw.length !== expected.length || !timingSafeEqual(raw, expected) || !inbox.authorized())
      return c.json({ error: "denied" }, 401);
    await next();
  });
  protectedRoutes?.(app);
  app.post(
    "/messages",
    bodyLimit({ maxSize: 128 * 1024, onError: (c) => c.json({ error: "too_large" }, 413) }),
    async (c) => {
      if (c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json")
        return c.json({ error: "invalid" }, 415);
      let body: unknown;
      try {
        body = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(await c.req.arrayBuffer()),
        );
      } catch {
        return c.json({ error: "invalid" }, 400);
      }
      const message = parseMessage(body);
      if (!message) return c.json({ error: "invalid" }, 400);
      const result = inbox.accept(message);
      if (!result) return c.json({ error: "denied" }, 401);
      if (result.kind === "conflict") return c.json({ error: "conflict" }, 409);
      // The committed row is authoritative. A failed hint is recovered by scanning.
      if (result.kind === "new")
        void Promise.resolve()
          .then(wake)
          .catch(() => console.warn("wake_failed"));
      return c.json(result, result.kind === "new" ? 202 : 200);
    },
  );
  app.get("/messages", (c) => {
    const rows = inbox.read();
    return rows ? c.json(rows) : c.json({ error: "denied" }, 401);
  });
  app.get("/messages/:id", (c) => {
    const row = inbox.read(c.req.param("id"))?.[0];
    return row ? c.json(row) : c.json({ error: "not_found" }, 404);
  });
  return app;
}
