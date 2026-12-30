import type { Hono, Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { parseChange, validText, type Domain } from "../../../packages/core/src/memory.js";
import { flatJson } from "../../../packages/core/src/goal.js";
import { search } from "../../../packages/memory/src/search.js";
import type { Control } from "./control.js";
import { parse } from "./approvals.js";

const missing = (c: Context) => c.json({ error: "not_found" }, 404);
const conflict = (c: Context) => c.json({ error: "conflict" }, 409);
const invalid = (c: Context) => c.json({ error: "invalid" }, 400);
const limit = bodyLimit({
  maxSize: 128 * 1024,
  onError: (c) => c.json({ error: "too_large" }, 413),
});
async function raw(c: Context) {
  if (c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json")
    throw Error("invalid content type");
  return new TextDecoder("utf-8", { fatal: true }).decode(await c.req.arrayBuffer());
}
export function memoryRoutes(app: Hono, control: Control, wake: () => void) {
  const { db, write, memory: mem, approvals: book } = control;
  if (!mem || !book) throw Error("memory unavailable");
  function check(restrict = false) {
    if (!mem || !control.authorized()) throw Error("invalid binding");
    return mem.tick(restrict);
  }
  function read(c: Context, kind: string, get: (now: number) => unknown) {
    return write(() => {
      const now = check();
      const result = get(now);
      const final = check();
      const value = final === now ? result : get(final);
      db.prepare("INSERT INTO memory_access(kind,at) VALUES(?,?)").run(kind, final);
      return value ? c.json(value) : missing(c);
    });
  }
  function owns(event: string, domain: Domain) {
    const r = mem?.change(event);
    return !!r && r.domain === domain && r.authority === mem?.stamp().authority;
  }
  function notify() {
    void Promise.resolve()
      .then(wake)
      .catch(() => console.warn("wake_failed"));
  }
  app.get("/memory/uses/:event", (c) =>
    read(c, "usage", (now) => {
      const u = mem.use(c.req.param("event"));
      if (!u) return;
      const visible = mem.visible("workspace", now, "inject");
      const resolve = (x: { id: string; revision: number; grant?: string; rule?: string }) => {
        const n = visible.find(
          (n) => n.id === x.id && n.revision === x.revision && n.grant === x.grant,
        );
        return n && (!x.rule || n.rule === x.rule)
          ? { id: n.id, revision: n.revision, path: x.rule ? "rule" : "search", rule: x.rule }
          : { historical: true };
      };
      return {
        at: u.at,
        lines: u.lines,
        bytes: u.bytes,
        omitted: u.omitted,
        eligible: u.eligible,
        selected: u.selected.map(resolve),
        hit: u.hit ? resolve(u.hit) : null,
      };
    }),
  );
  for (const domain of ["workspace", "personal"] as const) {
    const base = `/memory/${domain}`;
    app.get(`${base}/notes/:id`, (c) =>
      read(c, "note", (now) => mem.detail(domain, c.req.param("id") ?? "", now)),
    );
    app.get(`${base}/topics/:id`, (c) =>
      read(c, "topic", (now) => {
        const list = mem.visible(domain, now, "display").filter((n) => !n.grant);
        const note = list.find((n) => n.id === c.req.param("id"));
        if (note) return list.filter((n) => n.topic === note.topic).map(mem.project);
      }),
    );
    app.get(`${base}/changes`, (c) =>
      read(c, "changes", () => ({
        ...(domain === "workspace" ? { rules: mem.stamp().rules } : {}),
        items: db
          .prepare(
            `SELECT c.event,c.note,coalesce(e.state,'revoked') state,i.id approval,a.state decision
             FROM memory_change c LEFT JOIN event e ON e.id=c.event
             LEFT JOIN memory_grant g ON g.id=c.note AND g.revoked=c.event
             LEFT JOIN intent i ON i.event=e.id LEFT JOIN approval a ON a.id=i.id
             WHERE c.domain=? AND c.authority=? AND (e.id IS NOT NULL OR g.id IS NOT NULL)
             ORDER BY c.rowid DESC LIMIT 100`,
          )
          .all(domain, mem.stamp().authority),
      })),
    );
    app.get(`${base}/changes/:event`, (c) =>
      read(c, "change", () => {
        const event = c.req.param("event") ?? "";
        if (!owns(event, domain)) return;
        if (domain === "personal") {
          const revoke = db
            .prepare(`SELECT c.event,c.created,g.id AS grant,'revoked' AS state,'revoked' AS effect
            FROM memory_change c JOIN memory_grant g ON g.revoked=c.event AND g.id=c.note
            WHERE c.event=?`)
            .get(event);
          if (revoke) return revoke;
        }
        const card = book.byEvent(event);
        if (card?.status === "confirmed") book.verify(card);
        return db
          .prepare(
            "SELECT e.id event,e.state,i.id approval,a.state decision,x.status effect,o.state delivery FROM event e LEFT JOIN intent i ON e.id=i.event LEFT JOIN approval a ON a.id=i.id LEFT JOIN effect x ON x.id=i.id LEFT JOIN outbox o ON e.id=o.event WHERE e.id=?",
          )
          .get(event);
      }),
    );
    app.get(`${base}/approvals/:id`, (c) =>
      read(c, "card", (now) => {
        const i = book.byId(c.req.param("id") ?? "");
        if (!i || !owns(i.event, domain)) return;
        const value = book.readCard(i, "owner");
        if (value.integrityError) return;
        const pending = i.state === "pending" && now < i.expires;
        const details = pending ? mem.inspect(i.event, now) : null;
        if (
          details &&
          (!value.detail || !("text" in value.detail) || value.detail.text !== details.reference)
        )
          return;
        return {
          id: i.id,
          event: i.event,
          state: now >= i.expires && i.state === "pending" ? "expired" : i.state,
          revision: i.revision,
          created: i.created,
          expires: i.expires,
          effect: i.status,
          ...(pending ? { digest: i.digest, details } : {}),
          ...(i.state === "approved" ? { digest: i.digest } : {}),
        };
      }),
    );
    for (const action of ["decisions", "reconcile"]) {
      app.post(`${base}/approvals/:id/${action}`, limit, async (c) => {
        let d: ReturnType<typeof parse>;
        try {
          d = parse(await raw(c), action === "reconcile");
        } catch {
          return invalid(c);
        }
        if (!d) return invalid(c);
        const decision = { ...d, key: JSON.stringify([domain, mem.stamp().authority, d.key]) };
        const response = write(() => {
          check();
          const card = book.byId(c.req.param("id") ?? "");
          if (!card || !owns(card.event, domain)) return null;
          if (action === "reconcile") {
            if (card.status === "confirmed") book.verify(card);
            return { state: card.state, effect: card.status ?? "absent" };
          }
          return book.decision(card.id, decision);
        });
        if (response === null) return missing(c);
        if (!response) return conflict(c);
        notify();
        return c.json(response);
      });
    }
    for (const revoke of domain === "personal" ? [false, true] : [false]) {
      app.post(base + (revoke ? "/grants/:id/revoke" : "/changes"), limit, async (c) => {
        let cmd: ReturnType<typeof parseChange>;
        try {
          cmd = parseChange(await raw(c), domain, revoke ? c.req.param("id") : undefined);
        } catch {
          return invalid(c);
        }
        const command = cmd;
        const verified = mem.prepareCheck(command);
        const result = write(() => {
          check(revoke || command.action === "forget");
          return mem.submit(domain, command, verified);
        });
        if (!result) return conflict(c);
        notify();
        return c.json(result, result.status as 200 | 202);
      });
    }
    app.post(`${base}/search`, limit, async (c) => {
      let q: ReturnType<typeof flatJson>;
      try {
        q = flatJson(await raw(c));
      } catch {
        return invalid(c);
      }
      const { query, layer = "notes", count = 5 } = q;
      if (
        !validText(query, 256) ||
        !Number.isSafeInteger(count) ||
        count < 1 ||
        count > 20 ||
        !Object.keys(q).every((x) => ["query", "layer", "count"].includes(x)) ||
        !(layer === "notes" || (layer === "history" && domain === "workspace"))
      )
        return invalid(c);
      if (layer === "history") {
        write(() => check());
        const history = () =>
          (control.read() ?? []).map((m) => ({
            id: String(m.id),
            observed: Number(
              db.prepare("SELECT created FROM event WHERE id=?").get(String(m.id))?.created,
            ),
            text: [m.input, m.answer].join("\n"),
          }));
        const results = search(history(), query, count);
        const current = history();
        return read(c, "history", () =>
          results.filter((r) => current.some((m) => m.id === r.id && m.text === r.text)),
        );
      }
      const docs = write(() => mem.visible(domain, check(), "display"));
      const results = search(docs, query, count);
      return read(c, "search", (now) => {
        const visible = mem.visible(domain, now, "display");
        return results.flatMap((n) => {
          const value = visible.find(
            (v) => v.id === n.id && v.revision === n.revision && v.grant === n.grant,
          );
          return value ? [mem.project(value)] : [];
        });
      });
    });
  }
}
