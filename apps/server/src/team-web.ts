import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { teamCommand } from "../../../packages/core/src/team.js";
import { openTeam, type TeamConfig } from "./team.js";

export function teamApi(config: TeamConfig, init = false) {
  const control = openTeam(config, init);
  const expected = Buffer.from(`Bearer ${config.token}`);
  const app = new Hono();
  app.onError((_, c) => c.json({ error: "unavailable" }, 503));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    const url = new URL(c.req.url);
    const origin = c.req.header("origin");
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      c.req.header("host") !== url.host ||
      ((origin !== undefined || c.req.method !== "GET") && origin !== url.origin)
    )
      return c.json({ error: "denied" }, 403);
    await next();
  });
  app.get("/", (c) => c.html(page));
  app.get("/team.js", (c) =>
    c.body(`(${client.toString()})()`, 200, {
      "Content-Type": "text/javascript; charset=utf-8",
    }),
  );
  app.get("/team.css", (c) => c.body(styles, 200, { "Content-Type": "text/css" }));
  app.use("/team", async (c, next) => {
    const raw = Buffer.from(c.req.header("authorization") ?? "");
    if (raw.length !== expected.length || !timingSafeEqual(raw, expected))
      return c.json({ error: "denied" }, 401);
    await next();
  });
  app.get("/team", (c) => c.json(control.read()));
  app.post(
    "/team",
    bodyLimit({ maxSize: 16384, onError: (c) => c.json({ error: "too_large" }, 413) }),
    async (c) => {
      if (c.req.header("content-type") !== "application/json")
        return c.json({ error: "invalid" }, 415);
      let command: ReturnType<typeof teamCommand>;
      try {
        command = teamCommand(
          new TextDecoder("utf-8", { fatal: true }).decode(await c.req.arrayBuffer()),
        );
      } catch {
        return c.json({ error: "invalid" }, 400);
      }
      const receipt = control.change(command);
      return receipt
        ? c.json(receipt, receipt.duplicate ? 200 : 201)
        : c.json({ error: "conflict" }, 409);
    },
  );
  return { control, app };
}

const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>团队 · EverDot</title><link rel="stylesheet" href="/team.css"><script defer src="/team.js"></script>
<main><small>EverDot / 本机管理</small><h1>我的团队</h1>
<form id="login"><input type="password" autocomplete="off" required placeholder="属主令牌" aria-label="属主令牌"><button>打开团队</button></form>
<p role="status" id="status"></p>
<section hidden><button id="refresh">刷新</button> <button id="logout">退出</button>
<h2>Dot</h2><form id="createDot"><input name="name" required placeholder="名称" aria-label="Dot 名称"><input name="role" required placeholder="长期委托或角色" aria-label="角色"><button>新建独立记忆域的 Dot</button></form>
<div id="dots"></div><h2>群聊</h2><form id="createGroup"><input name="name" required placeholder="群名" aria-label="群名"><button>建群</button></form><div id="groups"></div></section></main></html>`;
const styles = `body{font:16px/1.6 system-ui;color:#163537;background:#f4f7f6}main{max-width:780px;margin:6vh auto;padding:16px}small{color:#346660}article{padding:16px;background:white;margin:12px 0;border-radius:12px;overflow-wrap:anywhere}input,button{font:inherit;padding:7px 12px;border:1px solid #bdceca;border-radius:8px;margin:4px;max-width:90%}button{background:#12645b;color:white;cursor:pointer}button:disabled{opacity:.5}#status{color:#973616}`;

function client() {
  const get = (id: string) => document.getElementById(id) as HTMLElement;
  let token = "",
    version = 0,
    busy = false;
  const login = get("login") as HTMLFormElement;
  const section = document.querySelector("section") as HTMLElement;
  function button(parent: HTMLElement, label: string, action: () => void) {
    const b = document.createElement("button");
    b.textContent = label;
    b.onclick = action;
    parent.append(b);
  }
  async function update(change?: Record<string, string>) {
    if (busy) return;
    busy = true;
    get("status").textContent = "";
    try {
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      if (change) {
        const result = await fetch("/team", {
          method: "POST",
          headers,
          body: JSON.stringify({ ...change, key: crypto.randomUUID(), version }),
        });
        if (!result.ok) throw Error();
      }
      const response = await fetch("/team", { headers });
      if (!response.ok) throw Error();
      const state = (await response.json()) as {
        version: number;
        dots: { id: string; name: string; role: string; enabled: number }[];
        groups: { id: string; name: string }[];
        members: { room: string; dot: string }[];
      };
      version = state.version;
      login.hidden = true;
      section.hidden = false;
      get("dots").replaceChildren();
      get("groups").replaceChildren();
      for (const d of state.dots) {
        const row = document.createElement("article");
        row.textContent =
          d.name +
          " · " +
          d.id.slice(0, 8) +
          " ｜ " +
          d.role +
          (d.enabled ? " · 本地模型 · 未启用工具或连接" : " · 已停用");
        if (d.enabled)
          button(row, "停用", () => {
            if (confirm("停用后会退出所有群，当前无法恢复。"))
              void update({ action: "disable", id: d.id });
          });
        get("dots").append(row);
      }
      for (const g of state.groups) {
        const row = document.createElement("article");
        row.textContent = `${g.name} · ${g.id.slice(0, 8)}`;
        for (const d of state.dots.filter((d) => d.enabled)) {
          const member = state.members.some((m) => m.room === g.id && m.dot === d.id);
          button(
            row,
            `${(member ? "移除 " : "邀请 ") + d.name} · ${d.id.slice(0, 8)}`,
            () => void update({ action: member ? "remove" : "join", id: g.id, dot: d.id }),
          );
        }
        get("groups").append(row);
      }
      if (change && (change.action === "createDot" || change.action === "createGroup"))
        (get(change.action) as HTMLFormElement).reset();
    } catch {
      get("status").textContent = "无法确认操作结果。请核对令牌和输入，刷新查看最新状态后再操作。";
    } finally {
      busy = false;
    }
  }
  login.onsubmit = (e) => {
    e.preventDefault();
    token = login.querySelector("input")?.value ?? "";
    login.reset();
    void update();
  };
  get("refresh").onclick = () => void update();
  get("logout").onclick = () => location.reload();
  for (const action of ["createDot", "createGroup"]) {
    const form = get(action) as HTMLFormElement;
    form.onsubmit = (e) => {
      e.preventDefault();
      void update({
        ...(Object.fromEntries(new FormData(form)) as Record<string, string>),
        action,
      });
    };
  }
}
