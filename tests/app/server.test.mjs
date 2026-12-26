import { fork } from "node:child_process";
import { request } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fixture } from "./fixture.mjs";

async function launch(config) {
  const p = fork("dist/apps/server/src/main.js", [], {
    silent: true,
    execArgv: [],
    env: {
      ...process.env,
      EVERDOT_DATA: config.dir,
      EVERDOT_TOKEN: config.token,
      EVERDOT_MODEL: "local",
      EVERDOT_PORT: "0",
    },
  });
  let log = "";
  for (const stream of [p.stdout, p.stderr])
    stream.on("data", (data) => {
      log += data;
    });
  const exit = once(p, "exit");
  let port;
  try {
    const [msg] = await Promise.race([
      once(p, "message", { signal: AbortSignal.timeout(10000) }),
      exit,
    ]);
    if (!msg?.port) throw Error(log);
    port = msg.port;
  } catch (e) {
    p.kill();
    await exit;
    throw e;
  }
  async function api(id = "", body, token = config.token) {
    const res = await fetch(`http://127.0.0.1:${port}/messages${id ? `/${id}` : ""}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, data: await res.json() };
  }
  async function wait(id) {
    const deadline = performance.now() + 8000;
    while (performance.now() < deadline) {
      const result = await api(id);
      assert.equal(result.status, 200);
      if (result.data.state === "delivered") return result.data;
      assert.equal(result.data.answer, null);
      await delay(30);
    }
    throw Error("delivery timeout");
  }
  async function stop(drain) {
    const timer = setTimeout(() => p.kill("SIGKILL"), 5000);
    try {
      p.send("stop");
      await drain?.();
      assert.equal((await exit)[0], 0);
    } finally {
      clearTimeout(timer);
    }
    assert.ok(!log.includes(config.token) && !log.includes("private-payload"));
  }
  return { api, wait, stop, port };
}
test("AC04.1 R3 a POST draining at shutdown stays pending until restart", async (t) => {
  const { config } = fixture(t);
  const server = await launch(config);
  const body = JSON.stringify({ key: "drain", text: "after-stop" });
  const req = request({
    host: "127.0.0.1",
    port: server.port,
    path: "/messages",
    method: "POST",
    agent: false,
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "application/json",
      expect: "100-continue",
      "content-length": Buffer.byteLength(body),
    },
  });
  const ready = once(req, "continue", { signal: AbortSignal.timeout(3000) });
  req.flushHeaders();
  await ready;
  await server.stop(async () => {
    const deadline = performance.now() + 3000;
    for (;;) {
      const socket = connect(server.port, "127.0.0.1");
      try {
        await once(socket, "connect");
      } catch (e) {
        assert.equal(e.code, "ECONNREFUSED");
        break;
      } finally {
        socket.destroy();
      }
      assert.ok(performance.now() < deadline);
      await delay(10);
    }
    const response = once(req, "response");
    req.end(body);
    const [res] = await response;
    res.resume();
    assert.equal(res.statusCode, 202);
  });
  const db = new DatabaseSync(join(config.dir, "control.db"), { readOnly: true });
  let id;
  try {
    const row = db.prepare("SELECT id,state FROM event").get();
    id = row.id;
    assert.deepEqual(
      [
        row.state,
        db.prepare("SELECT count(*) n FROM run").get().n,
        db.prepare("SELECT count(*) n FROM attempt").get().n,
      ],
      ["pending", 0, 0],
    );
  } finally {
    db.close();
  }
  const restarted = await launch(config);
  try {
    assert.equal((await restarted.wait(id)).answer, "[local 1] after-stop");
  } finally {
    await restarted.stop();
  }
});
test("AC01.2 loopback E2E with real Pi, local model, restart and same chat", async (t) => {
  const { config } = fixture(t);
  const input = { key: "1", text: "private-payload" };
  const server = await launch(config);
  let first;
  try {
    assert.equal((await server.api("", input, "bad")).status, 401);
    const submitted = await server.api("", input);
    assert.equal(submitted.status, 202);
    first = await server.wait(submitted.data.id);
    assert.equal(first.answer, "[local 1] private-payload");
  } finally {
    await server.stop();
  }
  const next = await launch(config);
  try {
    assert.deepEqual((await next.api(first.id)).data, first);
    assert.equal((await next.api(first.id, undefined, "wrong")).status, 401);
    assert.equal((await next.api("", input)).data.id, first.id);
    assert.equal((await next.api("", { ...input, text: "changed" })).status, 409);
    const second = await next.api("", { key: "2", text: "next" });
    assert.equal((await next.wait(second.data.id)).answer, "[local 2] next");
    assert.deepEqual(
      (await next.api()).data.map((x) => x.id),
      [first.id, second.data.id],
    );
  } finally {
    await next.stop();
  }
  const db = new DatabaseSync(join(config.dir, "control.db"), { readOnly: true });
  try {
    const rows = db
      .prepare(`SELECT e.id,e.task,e.submission,r.id AS run,o.session,e.duplicates
    FROM event e JOIN run r ON r.event=e.id JOIN attempt a ON a.run=r.id
    JOIN outbox o ON o.event=e.id JOIN visible v ON v.event=e.id ORDER BY e.seq`)
      .all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].session, rows[1].session);
    for (const key of ["run", "task", "submission"]) assert.notEqual(rows[0][key], rows[1][key]);
    assert.equal(rows[0].duplicates, 1);
  } finally {
    db.close();
  }
});
