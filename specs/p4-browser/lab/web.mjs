import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { serve } from "@hono/node-server";
import { once } from "node:events";
import { keys, token } from "../../../tests/app/private.mjs";
import { createApi } from "../../../dist/apps/server/src/api.js";
import { execute } from "../../../dist/packages/runtime/src/session.js";
import { startWorker } from "../../../dist/packages/worker/src/pump.js";

const { chromium } = createRequire(import.meta.url)(process.env.EVERDOT_PLAYWRIGHT || "playwright");
const chrome = await chromium.launch({
  channel: process.env.EVERDOT_BROWSER || "chrome",
  headless: true,
});
const dir = mkdtempSync(join(tmpdir(), "everdot-web-"));
const config = {
  dir,
  token: token(),
  keys: keys(),
  dot: "dot",
  chat: "private",
  principal: "demo",
};
let stop;
const errors = [];
async function launch(width, init) {
  const { app, control } = createApi(config, () => worker.wake(), init ? "init" : "open");
  const worker = startWorker(control, execute);
  const server = serve({
    fetch: app.fetch,
    port: 0,
    hostname: "127.0.0.1",
    overrideGlobalObjects: false,
  });
  await once(server, "listening");
  const context = await chrome.newContext({ viewport: { width, height: 860 } });
  stop = async () => {
    await context.close();
    await worker.stop();
    await new Promise((resolve) => server.close(resolve));
    control.db.close();
    stop = null;
  };
  const page = await context.newPage();
  page.setDefaultTimeout(120000);
  page.on("pageerror", (e) => errors.push(e.name));
  page.on("response", (r) => {
    if (r.url().includes(config.token) || r.headers()["cache-control"] !== "no-store")
      errors.push("response");
  });
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.fill("#token", config.token);
  await page.click("#access button");
  await page.waitForSelector("#new");
  return page;
}
try {
  let page = await launch(1200, true);
  await page.click("#new");
  await page.fill("#objective", "核对合成活动");
  await page.check("#register");
  await page.fill("#interval", "1");
  await page.click("#create .primary");
  await page.getByText("核对报名 · 仅提交一次").waitFor();
  await stop();
  page = await launch(390, false);
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  await page
    .getByText(/guest-a/)
    .first()
    .waitFor();
  await click("批准本次写入");
  await page
    .getByText(/报名成功。回执/)
    .first()
    .waitFor();
  for (const detail of await page.locator("#details details").all()) {
    await detail.locator("summary").click();
    await detail.getByText("核对标题截图").click();
    await page.waitForSelector("#proof canvas");
    await page.click("#dismiss");
    await detail.getByText("查看活动说明").click();
    await page.getByText(/Activity: garden/).waitFor();
    await page.click("#dismiss");
  }
  assert.equal(await page.locator("#details details").count(), 2);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
  console.log("PASS browser registration, restart, 4 original objects, no-store, 1200 and 390 px");
} finally {
  await stop?.();
  await chrome.close();
  rmSync(dir, { recursive: true, force: true });
}
