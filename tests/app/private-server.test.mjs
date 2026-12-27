import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fixture } from "./fixture.mjs";
import { keys, token } from "./private.mjs";

test(
  "AC04.1 P2 local server restart, approval, audit and tokenless reconciliation",
  { timeout: 30000 },
  async (t) => {
    const { config } = fixture(t);
    const ring = JSON.stringify(keys()),
      auditToken = token();
    const sample = "test-private-🟠";
    let logs = "";
    async function boot(mode, audit) {
      const env = {
        ...process.env,
        EVERDOT_MODE: mode,
        EVERDOT_DATA: config.dir,
        EVERDOT_MODEL: "local",
        EVERDOT_KEYS: ring,
        EVERDOT_PORT: "0",
        EVERDOT_AUDITOR: audit ? JSON.stringify(audit) : "",
        EVERDOT_TOKEN: mode === "reconcile" ? "" : config.token,
      };
      const child = fork("dist/apps/server/src/main.js", [], { env, silent: true, execArgv: [] });
      for (const s of [child.stdout, child.stderr])
        s.on("data", (b) => {
          logs += b;
        });
      const exit = once(child, "exit");
      if (mode === "reconcile") {
        assert.equal((await exit)[0], 0);
        return;
      }
      try {
        const [ready] = await Promise.race([
          once(child, "message", { signal: AbortSignal.timeout(5000) }),
          exit,
        ]);
        assert.ok(ready?.port);
        const get = async (path, body, auth = config.token) => {
          const r = await fetch(`http://127.0.0.1:${ready.port}${path}`, {
            method: body ? "POST" : "GET",
            headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(5000),
          });
          assert.ok(r.ok, String(r.status));
          return r.json();
        };
        return {
          get,
          stop: async () => {
            const timer = setTimeout(() => child.kill(), 5000);
            try {
              child.send("stop");
              assert.equal((await exit)[0], 0);
            } finally {
              clearTimeout(timer);
            }
          },
        };
      } catch (err) {
        child.kill();
        await exit;
        throw err;
      }
    }
    const until = async (fn) => {
      for (let n = 0; n < 150; n++) {
        const v = await fn();
        if (v) return v;
        await delay(30);
      }
      throw Error("timeout");
    };
    const first = await boot("private");
    let id, card;
    try {
      id = (await first.get("/messages", { key: "demo", text: `/save ${sample}` })).id;
      card = await until(async () => (await first.get(`/messages/${id}/approvals`))[0]);
      assert.equal(card.text, sample);
    } finally {
      await first.stop();
    }
    const second = await boot("private", {
      token: auditToken,
      session: card.session,
      expires: Date.now() + 60000,
      content: false,
    });
    try {
      await second.get(`/approvals/${card.id}/decisions`, {
        key: "d",
        action: "approve",
        revision: card.revision,
        digest: card.digest,
      });
      await until(async () => (await second.get(`/messages/${id}`)).state === "delivered");
      const result = await second.get(`/evidence/${card.target}`);
      assert.equal(result.text, sample);
      const a = await second.get(`/audit/runs/${card.run}`, null, auditToken);
      assert.equal(a.approval.effect, "confirmed");
      assert.equal(a.delivery.state, "delivered");
      assert.equal(a.approval.detail, undefined);
      const again = await second.get(`/audit/runs/${a.runs.at(-1).id}`, null, auditToken);
      assert.equal(again.approval.id, card.id);
    } finally {
      await second.stop();
    }
    await boot("reconcile");
    for (const secret of [sample, auditToken, config.token, ring])
      assert.ok(!logs.includes(secret));
  },
);
