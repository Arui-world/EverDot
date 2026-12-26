import { fork } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
export async function crash(config, point, clock, file = "./crash-child.mjs") {
  const p = fork(new URL(file, import.meta.url), [], { execArgv: [] });
  const exit = once(p, "exit");
  let calls = 0;
  try {
    const reached = new Promise((resolve, reject) => {
      p.on("message", (m) => {
        if (m.stage === "called") calls++;
        else if (m.stage === point) resolve(m.id);
        else reject(Error("unexpected barrier"));
      });
      p.once("exit", () => reject(Error("early exit")));
    });
    p.send({ config, point, clock });
    let timer;
    try {
      const id = await Promise.race([
        reached,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error("missing barrier")), 12000);
        }),
      ]);
      return { id, calls };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
    assert.equal((await exit)[1], "SIGKILL");
  }
}
