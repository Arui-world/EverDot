import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fixture } from "../../../tests/app/fixture.mjs";
import { keys } from "../../../tests/app/private.mjs";

test(
  "T01 T03 clean CLI, old host denied, offline collector does not prevent delivery",
  { timeout: 30000 },
  async (t) => {
    const { config } = fixture(t);
    const bodies = [];
    let healthy = false;
    const collector = createServer(async (req, res) => {
      let data = "";
      for await (const chunk of req) data += chunk;
      bodies.push(data);
      if (healthy) res.end("{}");
    });
    collector.listen(0, "127.0.0.1");
    await once(collector, "listening");
    t.after(() => {
      collector.closeAllConnections();
      collector.close();
    });
    const env = {
      EVERDOT_DATA: config.dir,
      EVERDOT_HOST: fixture(t).config.dir,
      EVERDOT_TOKEN: config.token,
      EVERDOT_MODEL: "local",
      EVERDOT_KEYS: JSON.stringify(keys()),
      EVERDOT_PORT: "0",
      EVERDOT_OTLP_PORT: String(collector.address().port),
    };
    const launch = (mode) => {
      const child = fork("dist/apps/server/src/main.js", [], {
        execArgv: [],
        silent: true,
        env: { ...env, EVERDOT_MODE: mode },
      });
      t.after(() => {
        if (child.exitCode === null) child.kill();
      });
      const exit = once(child, "close");
      let log = "";
      child.stdout.on("data", (x) => {
        log += x;
      });
      child.stderr.resume();
      return { child, exit, log: () => log.trim() };
    };
    const init = launch("delivery-init");
    assert.equal((await init.exit)[0], 0);
    env.EVERDOT_PIN = init.log();
    assert.match(env.EVERDOT_PIN, /^[a-f0-9]{64}$/);
    const start = async () => {
      const { child, exit } = launch("delivery");
      const [ready] = await once(child, "message", { signal: AbortSignal.timeout(8000) });
      return {
        stop: async () => {
          child.send("stop");
          assert.equal((await exit)[0], 0);
        },
        call: async (path, body) =>
          fetch(`http://127.0.0.1:${ready.port}${path}`, {
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${config.token}`,
            },
            method: body ? "POST" : "GET",
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(5000),
          }),
      };
    };
    const first = await start();
    assert.equal((await first.call("/ready")).status, 204);
    assert.equal((await launch("delivery").exit)[0], 1);
    const sample = { key: "hello", text: "never-in-telemetry" };
    const { id } = await (await first.call("/messages", sample)).json();
    let row;
    for (let i = 0; i < 120; i++) {
      row = await (await first.call(`/messages/${id}`)).json();
      if (row?.state === "delivered" && bodies.length) break;
      await delay(50);
    }
    assert.equal(row?.state, "delivered");
    assert.equal(bodies.length, 1);
    assert.ok(
      !bodies[0].includes(id) &&
        !bodies[0].includes(config.token) &&
        !bodies[0].includes(sample.text),
    );
    await delay(3100);
    healthy = true;
    assert.equal((await first.call("/operations/probe", {})).status, 204);
    assert.equal(bodies[1], '{"resourceSpans":[]}');
    await first.stop();
    const second = await start();
    const duplicate = await (await second.call("/messages", sample)).json();
    assert.equal(duplicate.id, id);
    assert.equal(duplicate.kind, "duplicate");
    await second.stop();
  },
);
