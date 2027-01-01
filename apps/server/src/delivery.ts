import { readdirSync } from "node:fs";
import { join } from "node:path";
import { root } from "../../../packages/evidence/src/vault.js";
import {
  acquire,
  empty,
  identity,
  journal,
  locked,
  pin,
  requireState,
  separate,
  syncDirectory,
} from "./generation.js";
import { isolatedCheck } from "../../../packages/worker/src/writer.js";
import { openControl, type Config } from "./control.js";
import { createApi } from "./api.js";
import { installExport } from "./export.js";
import { loopback, telemetry } from "./telemetry.js";

// Provision a new data directory with a separate, host-owned authority.
export function initializeDelivery(config: Config) {
  const host = config.host;
  requireState(host && config.keys && !config.guard && !readdirSync(config.dir).length);
  root(config.dir);
  separate(host, config.dir);
  const log = journal(host, true);
  try {
    const c = openControl(config);
    try {
      const path = join(config.dir, "delivery-host.db");
      const sessionLock = join(config.dir, `${c.session}.lock.db`);
      empty(sessionLock);
      const binding = locked(sessionLock);
      try {
        binding.exec("PRAGMA user_version=1;COMMIT");
      } finally {
        binding.close();
      }
      empty(path);
      const lease = locked(path);
      try {
        c.db.exec("PRAGMA application_id=1");
        lease.exec("PRAGMA user_version=1;COMMIT");
        syncDirectory(config.dir);
        const active = {
          dir: config.dir,
          files: identity(config.dir, c.session),
          session: c.session,
          authority: 1,
          generation: 1,
        };
        log.publish({ phase: "active", active, operation: "init" });
        return pin(log.owner, active);
      } finally {
        lease.close();
      }
    } finally {
      c.db.close();
    }
  } finally {
    log.close();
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
  requireState(config.host);
  const collector =
    options.collector === undefined ? undefined : telemetry(loopback(options.collector));
  const host = acquire(config.host, config.dir, expected);
  try {
    const { control, app } = createApi({ ...config, guard: host.current }, wake);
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
