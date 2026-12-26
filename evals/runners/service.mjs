import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { serve } from "@hono/node-server";
import { createApi } from "../../dist/apps/server/src/api.js";
import { startWorker } from "../../dist/packages/worker/src/pump.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { credentials, post, qwen } from "../../dist/packages/runtime/src/qwen.js";
import { boundedCall } from "./budget.mjs";
import { cases } from "../datasets/p1-v1.mjs";

// A separate server process for every turn. No secrets in command-line arguments.
process.once("message", ({ dir, token, root, index, turn, live }) => {
  if (live) {
    if (live !== true || root !== resolve("evals/runs/p1-v1")) throw Error("invalid_scope");
    const grant = JSON.parse(readFileSync(join(root, "reservation.json"), "utf8"));
    if (grant.count !== 3 || grant.fen !== 330) throw Error("invalid_budget");
  }
  const key = live ? credentials(parseEnv(readFileSync(".env", "utf8"))) : null;
  const call = boundedCall(root, index, turn, (body, signal) => {
    if (key) return post(key, body, signal);
    return {
      model: qwen.modelId,
      choices: [
        {
          finish_reason: "stop",
          message: { role: "assistant", content: cases[index].turns[turn].expected },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    };
  });
  const { control, app } = createApi(
    { dir, token, principal: "test_user", dot: "test_dot", chat: "private" },
    () => loop.wake(),
  );
  const loop = startWorker(control, (store, worker, job, options) =>
    execute(store, worker, job, { ...options, qwen: call }),
  );
  const server = serve(
    { fetch: app.fetch, hostname: "127.0.0.1", port: 0, overrideGlobalObjects: false },
    (info) => process.send({ port: info.port }),
  );
  process.once("disconnect", () => {
    const drained = loop.stop();
    server.close(async () => {
      await drained;
      control.db.close();
    });
  });
});
