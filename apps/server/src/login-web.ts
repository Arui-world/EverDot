import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { flatJson } from "../../../packages/core/src/json.js";
import { devices } from "../../../packages/worker/src/devices.js";
import { deviceCommand, type deviceWeb } from "./device-web.js";
import { lifetime, trustedClients, type LoginHost } from "./trusted-clients.js";
import type { deviceStore } from "./control.js";

const session = "__Host-everdot";
const pending = "__Host-everdot-request";
function cookie(c: Context, name: string) {
  const values = (c.req.header("cookie") ?? "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.startsWith(`${name}=`));
  if (!values.length) return "";
  const value = values[0]?.slice(name.length + 1);
  if (values.length !== 1 || !value || !/^[0-9a-f]{64}$/.test(value)) throw Error("invalid cookie");
  return value;
}
function set(c: Context, name: string, value: string, ms: number) {
  c.header(
    "Set-Cookie",
    `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${ms / 1000}`,
    { append: true },
  );
}
function proof(c: Context) {
  return {
    token: cookie(c, session),
    context: c.req.header("x-login-context"),
    csrf: c.req.header("x-login-csrf"),
  };
}
function reply(c: Context, result: unknown) {
  return result === null ? c.json({ error: "denied" }, 401) : c.json({ result });
}
function exact(data: Record<string, unknown>, fields: string[]) {
  return (
    Object.keys(data).length === fields.length && fields.every((k) => typeof data[k] === "string")
  );
}

// Isolated device API only. The trusted TLS host owns the listener, control
// store and owner console. No public bootstrap, issuer, or Bearer fallback.
export function loginWeb(
  control: ReturnType<typeof deviceStore>,
  target: Parameters<typeof deviceWeb>[1],
  host: LoginHost,
  initialize = false,
  clock = Date.now,
) {
  const login = trustedClients(control, host, initialize, clock);
  const fixed = Object.freeze({ ...target });
  const origin = new URL(host.origin);
  const app = new Hono();
  // Use the login transaction for the existing synchronous task commands.
  const work = devices(
    {
      ...control,
      write: <T>(fn: () => T) => {
        if (!control.db.isTransaction) throw Error("missing login transaction");
        return fn();
      },
    },
    () => undefined,
    clock,
  );
  app.onError((_, c) => c.json({ error: "unavailable" }, 503));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    const request = new URL(c.req.url);
    const source = c.req.header("origin");
    const site = c.req.header("sec-fetch-site");
    if (
      request.origin !== origin.origin ||
      c.req.header("host") !== origin.host ||
      request.search ||
      c.req.header("authorization") !== undefined ||
      (site !== undefined && site !== "same-origin") ||
      c.req.header("x-everdot-client") !== "v1" ||
      ((source !== undefined || c.req.method !== "GET") && source !== origin.origin) ||
      !["GET", "POST"].includes(c.req.method)
    )
      return c.json({ error: "denied" }, 403);
    await next();
  });
  app.get("/login", (c) => reply(c, login.status(proof(c))));
  app.get("/login/clients", (c) => reply(c, login.list(proof(c))));
  app.get("/tasks", (c) =>
    reply(
      c,
      login.access(proof(c), "read", () => ({ target: fixed, tasks: work.inspect() })),
    ),
  );
  app.post("*", bodyLimit({ maxSize: 128 * 1024 }), async (c) => {
    let data: ReturnType<typeof flatJson>;
    try {
      if (c.req.header("content-type") !== "application/json") throw Error();
      data = flatJson(new TextDecoder("utf-8", { fatal: true }).decode(await c.req.arrayBuffer()));
    } catch {
      return c.json({ error: "invalid" }, 400);
    }
    const path = c.req.path;
    const auth = proof(c);
    if (path === "/login/request" && exact(data, ["kind"])) {
      if (auth.token && login.status(auth)) return c.json({ error: "already_signed_in" }, 409);
      const issued = login.request(data.kind);
      if (!issued) return reply(c, null);
      const { proof: request, ...display } = issued;
      set(c, pending, request, lifetime.request);
      return reply(c, display);
    }
    if (
      ["/login/status", "/login/cancel", "/login/exchange"].includes(path) &&
      exact(data, ["id"])
    ) {
      const action =
        path === "/login/status" ? "status" : path === "/login/cancel" ? "cancel" : "exchange";
      if (action === "exchange" && auth.token && login.status(auth))
        return c.json({ error: "already_signed_in" }, 409);
      const result = login.application(data.id, cookie(c, pending), action);
      if (!result) return reply(c, null);
      if ("token" in result && typeof result.token === "string") {
        set(c, session, result.token, lifetime.absolute);
        set(c, pending, "", 0);
      }
      return reply(c, { state: result.state });
    }
    if (path === "/login/revoke" && exact(data, ["id"]))
      return reply(c, login.revoke(auth, data.id));
    if (path === "/login/activity" && exact(data, [])) return reply(c, login.activity(auth));
    if (path === "/login/logout" && exact(data, [])) {
      const result = login.logout(auth);
      if (result) set(c, session, "", 0);
      return reply(c, result);
    }
    if (path === "/tasks") {
      const conflict = new Error("invalid command");
      try {
        return reply(
          c,
          login.access(auth, "write", () => {
            try {
              return deviceCommand(work, fixed, data);
            } catch {
              // Throw through the transaction to roll back any partial command.
              throw conflict;
            }
          }),
        );
      } catch (error) {
        if (error !== conflict) throw error;
        return c.json({ error: "invalid_or_stale" }, 409);
      }
    }
    return c.json({ error: "invalid" }, 400);
  });
  return { app, owner: login.owner };
}
