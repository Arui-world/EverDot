import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:https";
import { getRequestListener } from "@hono/node-server";
import { lab } from "./v04.mjs";
import { deviceStore } from "../../../dist/apps/server/src/control.js";
import { loginWeb } from "../../../dist/apps/server/src/login-web.js";
import { loginClient } from "../../../dist/apps/server/src/login-client.js";
import { keys, token } from "../../../tests/app/private.mjs";
import { hash } from "../../../dist/packages/evidence/src/vault.js";

await lab(async ({ home, tls, listen, browser, owner }) => {
  const dir = join(home, "instance");
  mkdirSync(dir);
  const config = { dir, keys: keys(), token: token(), principal: "lab", dot: "lab", chat: "lab" };
  const target = {
    device: "desk",
    pairing: 1,
    application: "lab",
    window: "one",
    process: "sample",
    control: "field",
    snapshot: hash("synthetic"),
  };
  let control = deviceStore(config, true);
  let listener;
  const server = createServer(tls, (req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
      return res.end(`<!doctype html><title>Login lab</title><script>
      window.client=(${loginClient.toString()})(()=>{},localStorage);
      client.attach();
      </script>`);
    }
    return listener(req, res);
  });
  const origin = "https://one.everdot.test:" + (await listen(server));
  const host = {
    instance: control.session,
    principal: config.principal,
    generation: 1,
    origin,
    current: (db) => db === control.db && db.isTransaction,
    exclusive: (o) => o === origin,
    owner: () => true,
  };
  let api;
  function start(init) {
    api = loginWeb(control, target, host, init);
    listener = getRequestListener(api.app.fetch, { overrideGlobalObjects: false });
  }
  start(true);
  const approve = await owner((payload) => {
    const { id, code } = JSON.parse(payload);
    return api.owner.decide(id, code, true);
  });
  const open = async (ctx) => {
    const p = await ctx.newPage();
    await p.goto(origin);
    return p;
  };
  const post = (p, path, data) =>
    p.evaluate(
      async ({ path, data }) => {
        const response = await fetch(path, {
          method: "POST",
          headers: { "x-everdot-client": "v1", "content-type": "application/json" },
          body: JSON.stringify(data),
        });
        return { status: response.status, data: (await response.json()).result };
      },
      { path, data },
    );
  const check = (p) => p.evaluate(() => window.client.recheck());
  try {
    let context = await browser();
    const page = await open(context);
    assert.equal(await check(page), false);
    const { data } = await post(page, "/login/request", { kind: "web" });
    assert.equal(api.owner.pending().requests.length, 1);
    assert.equal((await post(page, "/login/exchange", { id: data.id })).status, 401);
    assert.equal(await approve(JSON.stringify({ id: data.id, code: data.code })), "ok");
    assert.equal((await post(page, "/login/exchange", { id: data.id })).status, 200);
    assert.ok(await check(page));
    assert.equal(await page.evaluate(() => document.cookie), "");
    assert.ok(
      await page.evaluate(() => window.client.protectedCall("/tasks", undefined, () => {})),
    );
    const tab = await open(context);
    assert.ok(await check(tab));
    const other = await context.browser().newContext();
    assert.equal(await check(await open(other)), false);
    await other.close();
    await context.close();
    control.db.close();
    control = deviceStore(config, false);
    start(false);
    context = await browser();
    const restored = await open(context);
    assert.ok(await check(restored));
    await context.setOffline(true);
    assert.equal(await restored.evaluate(() => window.client.logout()), false);
    await context.setOffline(false);
    await restored.reload();
    assert.equal(await check(restored), false);
    assert.equal(await check(restored), false);
    assert.equal(control.db.prepare("SELECT state FROM login_client").get().state, "logged_out");
    assert.equal(await restored.evaluate(() => localStorage.length), 0);
    console.log(
      "T06: protected enrollment, shared tabs, separate profile, restart, offline logout passed",
    );
  } finally {
    control.db.close();
  }
});
