// Synthetic clients against the isolated device instance. Does not start a device transport.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { serve } from "@hono/node-server";
import test from "node:test";
import { fixture } from "../../../tests/app/fixture.mjs";
import { keys } from "../../../tests/app/private.mjs";
import { deviceStore } from "../../../dist/apps/server/src/control.js";
import { deviceWeb } from "../../../dist/apps/server/src/device-web.js";
import { devices } from "../../../dist/packages/worker/src/devices.js";
import { hash } from "../../../dist/packages/evidence/src/vault.js";
import { targetOf, checkedEffect } from "../../../dist/packages/runtime/src/device.js";
import { deviceMessage } from "../../../dist/packages/core/src/device.js";
const { chromium } = createRequire(import.meta.url)(process.env.EVERDOT_PLAYWRIGHT);

test("AC03 two tabs, offline refresh, approval, receipt and logout", async (t) => {
  const { config, connections } = fixture(t);
  config.keys = keys();
  const store = deviceStore(config, true);
  connections.add(store.db);
  let terminal;
  const api = devices(store, () => terminal);
  const pair = generateKeyPairSync("ed25519");
  const signed = (message) => sign(null, Buffer.from(message), pair.privateKey).toString("base64");
  const key = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  function proof(kind) {
    const c = api.challenge(kind, "desk");
    return api.finish(c.nonce, key, signed(c.message), hash(key));
  }
  proof("pair");
  const { app, control } = deviceWeb(config, {
    application: "synthetic",
    process: "demo",
    device: "desk",
    pairing: 1,
    window: "one",
    control: "note",
    snapshot: hash("frame"),
  });
  connections.add(control.db);
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const contexts = [];
  try {
    const url = "http://127.0.0.1:" + server.address().port;
    const errors = [];
    async function login() {
      const context = await chromium.launchPersistentContext("", {
        headless: true,
        chromiumSandbox: true,
        executablePath: "/usr/bin/chromium",
      });
      contexts.push(context);
      const page = context.pages()[0];
      page.setDefaultTimeout(6000);
      page.on("pageerror", (e) => errors.push(e.name));
      await page.goto(url);
      await page.fill("#token", config.token);
      await page.click("#login button");
      await page.getByText("已同步").waitFor();
      return page;
    }
    const a = await login();
    const cdp = await a.context().newCDPSession(a);
    assert.deepEqual((await cdp.send("Page.getInstallabilityErrors")).installabilityErrors, []);
    // CR03: first lose the request, then lose only the response after durable creation.
    const creates = [];
    const traffic = [];
    await a.route("**/tasks", async (route) => {
      const req = route.request();
      traffic.push(req.method());
      if (req.method() !== "POST" || req.postDataJSON().action !== "write") return route.continue();
      creates.push(req.postDataJSON());
      if (creates.length === 1) return route.abort();
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      if (creates.length === 2) return route.abort();
      return route.fulfill({ response });
    });
    const goals = () => store.db.prepare("SELECT count(*) n FROM goal").get().n;
    async function reconnect() {
      await a.getByText("连接中断，请刷新核对").waitFor();
      await a.context().setOffline(true);
      await a.getByText("离线，操作已暂停").waitFor();
      await a.context().setOffline(false);
      await a
        .locator("#status")
        .filter({ hasText: /已同步|原请求|已创建/ })
        .waitFor();
    }
    await a.fill("#text", "synthetic-v03");
    await a.click("#create button");
    await reconnect();
    assert.equal(goals(), 0);
    assert.deepEqual(traffic, ["POST", "GET"]);
    assert.equal(await a.locator("#text").isEditable(), false);
    assert.equal(await a.inputValue("#text"), "synthetic-v03");
    await a.click("#create button");
    await reconnect();
    assert.equal(goals(), 1);
    assert.deepEqual(traffic, ["POST", "GET", "POST", "GET"]);
    // Resubmitting the form must not allocate another key for the lost response.
    assert.equal(await a.locator("#create").isVisible(), false);
    await a.getByText("原请求已创建，请核对任务").waitFor();
    await a.getByText(/已查证的原任务/).waitFor();
    await a.evaluate(() =>
      document.querySelector("#create").dispatchEvent(new Event("submit", { cancelable: true })),
    );
    await a.click("#refresh");
    await a.getByText("原请求已创建，请核对任务").waitFor();
    assert.equal(goals(), 1);
    assert.equal(creates.length, 2);
    assert.deepEqual(creates[1], creates[0]);
    await a.locator("article").waitFor();
    await a.getByText("另建委托").click();
    await a.getByText("已同步").waitFor();
    assert.equal(await a.inputValue("#text"), "");
    assert.equal(goals(), 1);
    const b = await login();
    await b.getByText("批准本次写入").click();
    await b.getByText(/等待原设备/).waitFor();
    await a.getByText("批准本次写入").click();
    await a.getByText("操作未接受，已刷新").waitFor();
    await a.context().setOffline(true);
    await a.getByText("离线，操作已暂停").waitFor();
    assert.equal(await a.locator("article").count(), 0);
    const { connection } = proof("connect");
    assert.ok(api.wake("desk", connection));
    const p = api.reserve();
    assert.ok(api.redeem(p.goal, connection, signed(deviceMessage("redeem", p, ""))));
    const record = {
      operation: p.operation,
      digest: p.digest,
      count: 1,
      target: targetOf(p),
      result: "applied",
      content: hash("synthetic-v03"),
    };
    terminal = { record };
    assert.ok(api.reconcile(p.goal, signed(deviceMessage("receipt", p, checkedEffect(p, record)))));
    assert.ok(api.deliver());
    await a.context().setOffline(false);
    await a.getByText(/已交付/).waitFor();
    assert.ok((await a.locator("article").innerText()).includes(p.goal));
    if (process.env.EVERDOT_ELECTRON) {
      const entry = fileURLToPath(new URL("./electron.cjs", import.meta.url));
      const shell = spawn(
        process.env.EVERDOT_ELECTRON,
        ["--ozone-platform=headless", "--disable-gpu", entry, "--handoff"],
        { stdio: ["pipe", "inherit", "inherit"], timeout: 30000, env: { PATH: process.env.PATH } },
      );
      const exit = once(shell, "exit");
      shell.stdin.end(
        JSON.stringify({ port: server.address().port, token: config.token, goal: p.goal }),
      );
      assert.equal((await exit)[0], 0);
    }
    await b.click("#logout");
    assert.equal(await b.locator("#tasks").innerText(), "");
    assert.deepEqual(
      await b.evaluate(async () => [
        localStorage.length,
        sessionStorage.length,
        (await caches.keys()).length,
      ]),
      [0, 0, 0],
    );
    assert.deepEqual(errors, []);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    server.close();
  }
});
