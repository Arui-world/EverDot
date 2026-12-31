import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { policy } from "../../../packages/core/src/approval.js";
import { root, vault } from "../../../packages/evidence/src/vault.js";
import { isolatedCheck } from "../../../packages/worker/src/writer.js";
import { openControl, checkKeyRing, type Config } from "./control.js";
import { createApi } from "./api.js";
import { installExport } from "./export.js";
import { loopback, telemetry } from "./telemetry.js";

function file(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n || !s.ino) throw Error("invalid file");
  return [s.dev, s.ino, s.birthtimeNs].join("/");
}

function identity(dir: string) {
  return [root(dir), file(join(dir, "control.db")), file(join(dir, "delivery-host.db"))].join(":");
}
function pin(files: string, session: string, authority: number) {
  return createHash("sha256")
    .update(JSON.stringify([files, session, authority]))
    .digest("hex");
}

// Provision once, separately from every subsequent start. Never adopt an existing directory.
export function initializeDelivery(config: Config) {
  root(config.dir);
  if (!config.keys || readdirSync(config.dir).length)
    throw Error("require empty delivery directory");
  const c = openControl(config);
  try {
    const host = new DatabaseSync(join(config.dir, "delivery-host.db"));
    host.close();
    return pin(identity(config.dir), c.session, 1);
  } finally {
    c.db.close();
  }
}

export function openDelivery(
  config: Config,
  expected: string,
  wake: () => void,
  options: { collector?: number; exportAudit?: boolean } = {},
) {
  if (!config.keys || config.auditor || !/^[0-9a-f]{64}$/.test(expected))
    throw Error("invalid profile");
  const keys = vault(config.dir, config.keys).identifiers;
  const files = identity(config.dir);
  const collector =
    options.collector === undefined ? undefined : telemetry(loopback(options.collector));
  const host = new DatabaseSync(
    `${pathToFileURL(join(config.dir, "delivery-host.db")).href}?mode=rw`,
  );
  function guard(db: DatabaseSync) {
    if (
      !host.isTransaction ||
      files !== identity(config.dir) ||
      db.prepare("PRAGMA user_version").get()?.user_version !== 7
    )
      return false;
    const r = db
      .prepare(
        "SELECT session,authority,observed FROM binding b,installation i WHERE b.id=1 AND b.enabled=1 AND i.id=1 AND i.mode=?",
      )
      .get(policy);
    if (
      !r ||
      pin(files, String(r.session), Number(r.authority)) !== expected ||
      Number(r.observed) > Date.now()
    )
      return false;
    checkKeyRing(db, keys, false);
    return true;
  }
  try {
    host.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    const { control, app } = createApi({ ...config, guard }, wake);
    try {
      const db = control.db;
      if (
        !control.authorized() ||
        !isolatedCheck(db, control.session, () => {}) ||
        db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" ||
        db.prepare("PRAGMA foreign_key_check").get()
      )
        throw Error("instance unavailable");
      // Registered after the owner-only middleware. No public download endpoint.
      if (options.exportAudit) installExport(app, control);
      if (collector)
        app.post("/operations/probe", async (c) => {
          if (!control.authorized()) return c.body(null, 403);
          return c.body(null, (await collector.probe()) ? 204 : 503);
        });
      function ready() {
        try {
          return (
            control.authorized() && db.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal"
          );
        } catch {
          return false;
        }
      }
      const serve: typeof app.fetch = (request, ...args) => {
        const path = new URL(request.url).pathname;
        if (request.method === "GET" && (path === "/live" || path === "/ready"))
          return new Response(null, {
            status: path === "/live" || ready() ? 204 : 503,
            headers: { "Cache-Control": "no-store" },
          });
        if (!ready()) return new Response(null, { status: 503 });
        return app.fetch(request, ...args);
      };
      return {
        control,
        fetch: serve,
        collector,
        close() {
          collector?.close();
          db.close();
          host.close();
        },
      };
    } catch (error) {
      control.db.close();
      throw error;
    }
  } catch (error) {
    host.close();
    throw error;
  }
}
