import { existsSync } from "node:fs";
import { join } from "node:path";
import { openControl } from "../../dist/apps/server/src/control.js";
import { reserveLog } from "../../dist/packages/worker/src/log.js";

process.once("message", ({ config, event }) => {
  const s = openControl(config);
  const release = join(config.dir, "release");
  const ok = reserveLog(
    {
      ...s,
      write: (fn) =>
        s.write(() => {
          const result = fn();
          process.send("reserved");
          const until = Date.now() + 10000;
          const wait = new Int32Array(new SharedArrayBuffer(4));
          while (!existsSync(release)) {
            if (Date.now() >= until) throw Error("missing release");
            Atomics.wait(wait, 0, 0, 5);
          }
          return result;
        }),
    },
    event,
    1,
  );
  process.send(ok ? "committed" : "lost");
  // No output of the reserved line before parent kills this process.
  setInterval(() => {}, 1000);
});
