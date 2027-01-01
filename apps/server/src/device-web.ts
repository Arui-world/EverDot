import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { flatJson } from "../../../packages/core/src/json.js";
import { deviceId, deviceTask, type DeviceTask } from "../../../packages/core/src/device.js";
import { devices } from "../../../packages/worker/src/devices.js";
import { deviceStore, type Config } from "./control.js";
import { deviceClient } from "./device-client.js";

// Deliberately not connected to main.ts. The host fixes the target. No node transport,
// signing material, lookup implementation or local execution facilities are exposed.
export function deviceWeb(
  config: Config,
  target: Omit<Extract<DeviceTask, { action: "read" }>, "action" | "expires" | "key">,
) {
  const fixed = Object.freeze({ ...target });
  const control = deviceStore(config, false);
  const work = devices(control, () => undefined);
  const expected = Buffer.from(`Bearer ${config.token}`);
  const app = new Hono();
  app.onError((_, c) => c.json({ error: "unavailable" }, 503));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; manifest-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    const url = new URL(c.req.url),
      origin = c.req.header("origin");
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      c.req.header("host") !== url.host ||
      ((origin !== undefined || c.req.method !== "GET") && origin !== url.origin)
    )
      return c.json({ error: "denied" }, 403);
    await next();
  });
  app.get("/", (c) => c.html(html));
  app.get("/device.css", (c) => c.body(css, 200, { "Content-Type": "text/css" }));
  app.get("/device.js", (c) =>
    c.body(`(${deviceClient.toString()})()`, 200, {
      "Content-Type": "text/javascript; charset=utf-8",
    }),
  );
  app.get("/manifest.webmanifest", (c) =>
    c.json({
      id: "/",
      name: "EverDot 设备委托",
      short_name: "EverDot",
      start_url: "/",
      display: "standalone",
      icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
    }),
  );
  app.get("/icon.svg", (c) =>
    c.body(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512"><rect width="512" height="512" rx="100" fill="#113d36"/><circle cx="264" cy="248" r="120" fill="#b9eb92"/></svg>',
      200,
      { "Content-Type": "image/svg+xml" },
    ),
  );
  app.use("*", async (c, next) => {
    const raw = Buffer.from(c.req.header("authorization") ?? "");
    if (
      /(?:^|;)\s*__Host-everdot(?:-request)?=/.test(c.req.header("cookie") ?? "") ||
      raw.length !== expected.length ||
      !timingSafeEqual(raw, expected) ||
      !control.authorized()
    )
      return c.json({ error: "denied" }, 401);
    await next();
  });
  app.get("/tasks", (c) => c.json({ target: fixed, tasks: work.list() }));
  app.post("/tasks", bodyLimit({ maxSize: 128 * 1024 }), async (c) => {
    if (c.req.header("content-type") !== "application/json")
      return c.json({ error: "invalid" }, 415);
    try {
      const data = flatJson(
        new TextDecoder("utf8", { fatal: true }).decode(await c.req.arrayBuffer()),
      );
      return c.json(deviceCommand(work, fixed, data));
    } catch {
      return c.json({ error: "invalid_or_stale" }, 409);
    }
  });
  return { app, control };
}
export function deviceCommand(
  work: Pick<ReturnType<typeof devices>, "create" | "change">,
  fixed: Parameters<typeof deviceWeb>[1],
  data: ReturnType<typeof flatJson>,
) {
  if (!deviceId(data.key)) throw Error();
  if (data.action === "write") {
    const a = deviceTask(data);
    for (const [k, v] of Object.entries(fixed)) if (data[k] !== v) throw Error();
    return { goal: work.create(a) };
  }
  if (
    !["approve", "deny", "cancel", "revoke"].includes(data.action) ||
    Object.keys(data).length !== 5 ||
    !deviceId(data.goal) ||
    !Number.isSafeInteger(data.revision) ||
    typeof data.digest !== "string"
  )
    throw Error();
  work.change(data.goal, data.revision, data.action, data.digest, data.key);
  return { goal: data.goal };
}
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>设备委托 · EverDot</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="manifest" href="/manifest.webmanifest">
<link rel="stylesheet" href="/device.css"><script defer src="/device.js"></script></head>
<body><header><b>EverDot</b>　设备委托 <span id="status" role="status">未连接</span></header>
<main><h1>设备委托</h1><p>隔离验证 · 仅使用合成数据，实际设备输入已关闭</p>
<form id="login" autocomplete="off"><label>属主令牌<input id="token" type="password" required autocomplete="off"></label><button>连接</button></form>
<section id="board" hidden><button id="refresh">刷新</button> <button id="logout">断开</button>
<form id="create" autocomplete="off"><strong>向指定控件写入</strong><pre id="target"></pre>
<label>合成内容<input id="text" required maxlength="1000"></label><button>创建待批委托</button></form><div id="tasks"></div></section></main></body></html>`;
const css = `body{margin:0;background:#f5f6f2;color:#173831;font:16px/1.6 system-ui}header{background:#113d36;color:white;padding:18px 5%}header b{font-size:21px}#status{float:right}main{max-width:760px;margin:36px auto;padding:0 20px}h1,p{margin:6px 0 14px}form,article{padding:22px;background:white;border:1px solid #dce2dc;border-radius:14px;margin:16px 0}input,button{font:inherit;padding:9px 14px;border-radius:8px;border:1px solid #bdc9c4;margin:6px 6px 6px 0}input{display:block;width:100%;box-sizing:border-box}button{cursor:pointer;color:white;background:#126859}button:disabled{opacity:.5}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f5f6f2;padding:10px}article{overflow-wrap:anywhere}`;
