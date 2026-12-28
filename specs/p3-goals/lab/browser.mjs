import { createRequire } from "node:module";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
const { chromium } = createRequire(import.meta.url)(process.env.EVERDOT_PLAYWRIGHT || "playwright");
const random = () => randomBytes(32).toString("hex");
const browser = await chromium.launch({
  channel: process.env.EVERDOT_BROWSER || "chrome",
  headless: true,
});
const dir = mkdtempSync(join(tmpdir(), "everdot-web-"));
const token = random();
const ring = JSON.stringify({
  active: "v1",
  versions: { v1: { ledger: random(), object: random() } },
});
let server,
  exit,
  logs = "";
const sentinel = "<b>合成文本</b>  &  sample";
async function boot() {
  server = fork("dist/apps/server/src/main.js", [], {
    silent: true,
    execArgv: [],
    windowsHide: true,
    env: {
      ...process.env,
      EVERDOT_DATA: dir,
      EVERDOT_MODE: "private",
      EVERDOT_MODEL: "local",
      EVERDOT_TOKEN: token,
      EVERDOT_KEYS: ring,
      EVERDOT_PORT: "0",
      EVERDOT_AUDITOR: "",
    },
  });
  exit = once(server, "exit");
  for (const stream of [server.stdout, server.stderr])
    stream.on("data", (b) => {
      logs += b;
    });
  const [ready] = await once(server, "message", { signal: AbortSignal.timeout(10000) });
  return `http://127.0.0.1:${ready.port}`;
}
async function stop() {
  if (server?.connected) server.send("stop");
  if (exit) assert.equal((await exit)[0], 0);
  server = undefined;
  exit = undefined;
}
const errors = [];
async function open(url, width) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(13000);
  page.on("pageerror", (e) => errors.push(e.name));
  page.on("response", (res) => {
    if (
      new URL(res.url()).pathname !== "/favicon.ico" &&
      res.headers()["cache-control"] !== "no-store"
    )
      errors.push("cache");
    if (res.url().includes(token)) errors.push("token in URL");
  });
  await page.goto(url);
  await page.fill("#token", token);
  await page.click("#access button");
  await page.waitForSelector("#new");
  return page;
}
async function create(page, objective, count) {
  await page.click("#new");
  await page.fill("#objective", objective);
  await page.fill("#count", String(count));
  if (count > 1) {
    await page.fill("#interval", "1");
    await page.check("#confirm");
    const due = await page.evaluate(() => {
      const d = new Date(Date.now() + 3500);
      return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
    });
    await page.fill("#due", due);
  }
  await page.check("#save");
  await page.fill("#text", sentinel);
  await page.click("#create .primary");
  await page.waitForSelector("#editor", { state: "hidden" });
}
try {
  let url = await boot(),
    page = await open(url, 1200);
  const click = (name) => page.getByRole("button", { name, exact: true }).click();
  await create(page, "每周项目跟进", 2);
  await page.getByText("已安排", { exact: true }).first().waitFor();
  await click("暂停");
  await page.locator("#details").getByText("已暂停", { exact: true }).waitFor();
  assert.equal(await page.locator("#list .chosen em").textContent(), "已暂停");
  await click("恢复");
  await page.getByRole("button", { name: "暂停", exact: true }).waitFor();
  await page.context().close();
  await stop();
  url = await boot();
  page = await open(url, 390);
  await page.getByRole("button", { name: "确认本期进度" }).waitFor();
  await page.context().setOffline(true);
  await page.getByText("离线 · 数据可能过期").waitFor();
  await page.context().setOffline(false);
  await page.locator("#error").waitFor({ state: "hidden" });
  await click("确认本期进度");
  await page.getByRole("button", { name: "批准本次写入" }).waitFor();
  await click("暂停");
  await page.getByRole("button", { name: "恢复", exact: true }).waitFor();
  await page.context().close();
  await stop();
  url = await boot();
  page = await open(url, 1200);
  await click("恢复");
  await page.getByRole("button", { name: "批准本次写入" }).waitFor();
  assert.equal(await page.locator("section pre").first().textContent(), sentinel);
  assert.equal(await page.locator("pre b").count(), 0);
  await click("批准本次写入");
  await page.getByText("交付 · 已送达").waitFor();
  await click("查看私有成果");
  await page.waitForSelector("#proof[open]");
  assert.equal(await page.locator("#proofText").textContent(), sentinel);
  await page.click("#dismiss");
  await create(page, "拒绝对照", 1);
  await click("拒绝");
  await page.getByText("已拒绝", { exact: true }).waitFor();
  assert.equal(readdirSync(dir).filter((f) => f.endsWith(".enc")).length, 1);
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  assert.equal(logs.includes(sentinel) || logs.includes(token), false);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      browser: browser.version(),
      contexts: 3,
      restarts: 2,
      approved: 1,
      denied: 1,
      artifacts: 1,
      errors: errors.length,
    }),
  );
} finally {
  await browser.close();
  await stop();
  rmSync(dir, { recursive: true, force: true });
}
