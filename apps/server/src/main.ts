import { isAbsolute } from "node:path";
import { initializeDelivery, openDelivery } from "./delivery.js";
import { serve } from "@hono/node-server";
import { execute } from "../../../packages/runtime/src/session.js";
import { startWorker } from "../../../packages/worker/src/pump.js";
import { openBrowserControl } from "./control.js";
import { createApi } from "./api.js";
import { teamApi } from "./team-web.js";
import { scanner } from "../../../packages/worker/src/inbox.js";
import { reconcileExisting } from "./reconcile.js";

function main() {
  const {
    EVERDOT_DATA: dir,
    EVERDOT_TOKEN: token,
    EVERDOT_MODEL: model,
    EVERDOT_PORT: portText = "3090",
  } = process.env;
  const mode = process.env.EVERDOT_MODE ?? "readonly";
  if (
    !dir ||
    !isAbsolute(dir) ||
    ![
      "private",
      "delivery-init",
      "delivery",
      "readonly",
      "memory-init",
      "collaboration-init",
      "collaboration",
      "memory",
      "reconcile",
      "browser-init",
      "browser",
      "browser-reconcile",
    ].includes(mode)
  )
    throw Error("invalid mode");
  const keys = mode !== "readonly" ? JSON.parse(process.env.EVERDOT_KEYS ?? "") : undefined;
  if (mode !== "readonly" && !keys) throw Error("missing keys");
  if (mode === "reconcile") {
    reconcileExisting(dir, keys, process.env.EVERDOT_HOST, process.env.EVERDOT_PIN);
    return;
  }
  if (mode === "browser-reconcile" || mode === "browser-init") {
    if (!token || model !== "local") throw Error("invalid browser configuration");
    const store = openBrowserControl(
      { dir, token, principal: "test_user", dot: "test_dot", chat: "private", keys },
      mode === "browser-init",
    );
    try {
      if (mode === "browser-reconcile" && !store.approvals?.reconcile(true))
        throw Error("writer busy");
    } finally {
      store.db.close();
    }
    return;
  }
  const auditor =
    (mode === "private" || mode === "browser" || mode === "memory") && process.env.EVERDOT_AUDITOR
      ? JSON.parse(process.env.EVERDOT_AUDITOR)
      : undefined;
  const port = Number(portText);
  if (
    !dir ||
    !isAbsolute(dir) ||
    !token ||
    model !== "local" ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535
  )
    throw Error("invalid configuration");
  if (mode === "delivery-init" || mode === "delivery") {
    if (
      process.platform !== "linux" ||
      process.arch !== "x64" ||
      process.versions.node.split(".")[0] !== "24"
    )
      throw Error("unsupported profile");
    const config = {
      dir,
      token,
      principal: "test_user",
      dot: "test_dot",
      chat: "private",
      keys,
      host: process.env.EVERDOT_HOST,
    };
    if (mode === "delivery-init") {
      console.log(initializeDelivery(config));
      return;
    }
    const collector = process.env.EVERDOT_OTLP_PORT;
    const profile = openDelivery(config, process.env.EVERDOT_PIN ?? "", () => pump.wake(), {
      collector: collector ? Number(collector) : undefined,
      exportAudit: process.env.EVERDOT_EXPORT === "1",
    });
    const pump = startWorker(profile.control, async (store, worker, job, options) => {
      const start = performance.now();
      let ok = false;
      try {
        const result = await execute(store, worker, job, options);
        ok = result === true;
        return result;
      } finally {
        try {
          profile.collector?.record(
            job.goal?.id ?? job.id,
            job.run,
            "run",
            ok,
            performance.now() - start,
          );
        } catch {
          // A failure even before enqueueing must not change the worker result.
          profile.collector?.close();
        }
      }
    });
    return listen(profile.fetch, port, () => pump.stop(), profile.close);
  }
  if (mode === "collaboration" || mode === "collaboration-init") {
    const { control, app } = teamApi({ dir, token, keys }, mode === "collaboration-init", () =>
      pump.wake(),
    );
    if (mode === "collaboration-init") return control.db.close();
    const pump = scanner(async () => {
      if ((await control.work.dispatch()) || (await control.work.run())) pump.wake();
    });
    return listen(app.fetch, port, pump.stop, () => control.db.close());
  }
  const { control, app } = createApi(
    { dir, token, principal: "test_user", dot: "test_dot", chat: "private", keys, auditor },
    () => loop.wake(),
    mode === "browser" ? "open" : mode === "memory" || mode === "memory-init" ? mode : undefined,
  );
  if (mode === "memory-init") {
    control.db.close();
    return;
  }
  const loop = startWorker(control, execute);
  listen(
    app.fetch,
    port,
    () => loop.stop(),
    () => control.db.close(),
  );
}
function listen(
  fetch: ReturnType<typeof createApi>["app"]["fetch"],
  port: number,
  drain: () => Promise<void>,
  close: () => void,
) {
  const server = serve(
    { fetch, hostname: "127.0.0.1", port, overrideGlobalObjects: false },
    (info) => {
      console.log(`EverDot local http://127.0.0.1:${info.port}`);
      process.send?.({ port: info.port });
    },
  );
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    const drained = drain();
    server.close(() => {
      void drained.finally(() => {
        close();
        if (process.connected) process.disconnect();
      });
    });
  }
  server.on("error", () => {
    process.exitCode = 1;
    console.error("listen_failed");
    stop();
  });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  if (process.send)
    process.on("message", (m) => {
      if (m === "stop") stop();
    });
}
try {
  main();
} catch {
  console.error("startup_failed: check private directory, identity, local model and schema");
  process.exitCode = 1;
}
