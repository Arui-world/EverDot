import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { fixture } from "../../../tests/app/fixture.mjs";
import { keys } from "../../../tests/app/private.mjs";
import { note } from "../../../tests/app/memory.mjs";
test(
  "AC03.2 memory-v1 CLI, HTTP, parked restart, approval and cross-session use",
  { timeout: 30000 },
  async (t) => {
    const { config } = fixture(t);
    const ring = JSON.stringify(keys());
    let log = "";
    async function server(mode, work) {
      const p = fork("dist/apps/server/src/main.js", [], {
        silent: true,
        execArgv: [],
        env: {
          ...process.env,
          EVERDOT_MODE: mode,
          EVERDOT_MODEL: "local",
          EVERDOT_DATA: config.dir,
          EVERDOT_PORT: "0",
          EVERDOT_KEYS: ring,
          EVERDOT_TOKEN: config.token,
          EVERDOT_AUDITOR: "",
        },
      });
      for (const stream of [p.stdout, p.stderr])
        stream.on("data", (b) => {
          log += b;
        });
      const end = once(p, "exit");
      if (mode === "memory-init") {
        assert.equal((await end)[0], 0);
        return;
      }
      try {
        const [ready] = await Promise.race([
          end,
          once(p, "message", { signal: AbortSignal.timeout(8000) }),
        ]);
        assert(ready?.port);
        const url = `http://127.0.0.1:${ready.port}`;
        const api = async (path, body) => {
          const response = await fetch(url + path, {
            method: body ? "POST" : "GET",
            headers: {
              authorization: `Bearer ${config.token}`,
              "content-type": "application/json",
            },
            body: body ? JSON.stringify(body) : undefined,
          });
          assert(response.ok, path);
          assert.equal(response.headers.get("cache-control"), "no-store");
          return path === "/" ? response.text() : response.json();
        };
        await work(api);
      } finally {
        if (p.connected) p.send("stop");
        await end;
      }
    }
    async function until(fn) {
      for (let n = 0; n < 200; n++) {
        const r = await fn();
        if (r) return r;
        await pause(30);
      }
      throw Error("not ready");
    }
    await server("memory-init");
    let pending, path;
    await server("memory", async (api) => {
      assert.match(await api("/"), /工作区记忆/);
      pending = await api("/memory/workspace/changes", note("start", "周报 SecretMarker"));
      const id = await until(
        async () => (await api(`/memory/workspace/changes/${pending.event}`)).approval,
      );
      path = `/memory/workspace/approvals/${id}`;
      assert.equal((await api(path)).state, "pending");
    });
    await server("memory", async (api) => {
      const { revision, digest, details } = await api(path);
      assert.equal(details.command.text, "周报 SecretMarker");
      await api(`${path}/decisions`, { action: "approve", key: "yes", revision, digest });
      await until(
        async () =>
          (await api(`/memory/workspace/changes/${pending.event}`)).delivery === "delivered",
      );
      const { id } = await api("/goals", {
        key: "new",
        objective: "周报",
        result: "memory",
        count: 1,
      });
      await until(async () => (await api(`/goals/${id}`)).delivery === "delivered");
      const [row] = await api("/messages");
      assert.equal((await api(`/memory/uses/${row.id}`)).hit.id, pending.id);
      assert.doesNotMatch(JSON.stringify(row), /SecretMarker/);
    });
    assert(!log.includes("SecretMarker") && !log.includes(config.token));
  },
);
