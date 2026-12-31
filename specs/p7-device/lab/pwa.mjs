// V03 Linux only. Use a disposable Chromium profile and the local synthetic origin.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { chromium } = createRequire(import.meta.url)(process.env.EVERDOT_PLAYWRIGHT);
const dir = mkdtempSync(join(tmpdir(), "everdot-pwa-"));
const manifest = {
  id: "/", name: "EverDot V03 lab", short_name: "V03", display: "standalone",
  start_url: "/", scope: "/",
  icons: [192, 512].map(size => ({ src: "/" + size, sizes: size + "x" + size, type: "image/png" })),
};
const assets = new Map([
  ["/", ["text/html", '<link rel="manifest" href="/manifest"><title>V03</title>Static shell']],
  ["/manifest", ["application/manifest+json", JSON.stringify(manifest)]],
  ["/private", ["text/plain", "synthetic-only"]],
  ["/sw.js", ["text/javascript", `
    self.addEventListener("install", e => e.waitUntil(caches.open("shell").then(c => c.add("/"))));
    self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
    self.addEventListener("fetch", e => {
      if (e.request.method === "GET" && e.request.url === self.location.origin + "/")
        e.respondWith(caches.match("/"));
    });
  `]],
]);
const server = createServer((req, res) => {
  const entry = assets.get(req.url);
  res.writeHead(entry ? 200 : 404, {
    "Content-Type": entry?.[0] ?? "text/plain", "Cache-Control": "no-store",
  });
  res.end(entry?.[1]);
});
let context;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const manifestId = "http://127.0.0.1:" + server.address().port + "/";
  context = await chromium.launchPersistentContext(join(dir, "profile"), {
    executablePath: "/usr/bin/chromium", headless: true, chromiumSandbox: true,
    env: { PATH: process.env.PATH, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir,
      XDG_DATA_HOME: dir, XDG_STATE_HOME: dir },
  });
  const page = context.pages()[0];
  for (const size of [192, 512]) {
    const icon = await page.evaluate(n => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = n;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "navy";
      ctx.fillRect(0, 0, n, n);
      return canvas.toDataURL().split(",")[1];
    }, size);
    assets.set("/" + size, ["image/png", Buffer.from(icon, "base64")]);
  }
  await page.goto(manifestId);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const read = () => page.evaluate(async () => (await fetch("/private")).text());
  assert.equal(await read(), "synthetic-only");
  assert.deepEqual(await page.evaluate(async () => {
    const urls = [];
    for (const name of await caches.keys())
      for (const req of await (await caches.open(name)).keys()) urls.push(req.url);
    return urls;
  }), [manifestId]);
  await context.setOffline(true);
  await page.reload();
  assert.equal(await page.title(), "V03");
  await assert.rejects(read(), /Failed to fetch/);
  await context.setOffline(false);
  assert.equal(await read(), "synthetic-only");
  console.log("static-only cache, offline shell, online recovery passed");
  const cdp = await context.newCDPSession(page);
  const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
  assert.deepEqual(installabilityErrors, []);
  console.log("installability passed");
  await cdp.send("PWA.install", { manifestId });
  try {
    const { targetId } = await cdp.send("PWA.launch", { manifestId });
    assert.ok(targetId);
    console.log("installed and launched");
  } finally {
    await cdp.send("PWA.uninstall", { manifestId });
  }
} finally {
  await context?.close();
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
