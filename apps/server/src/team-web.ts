import { brand, orbit, shell, icon } from "./shell.js";
import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { supported } from "../../../packages/runtime/src/windows-peer.js";
import { command } from "../../../packages/core/src/collaboration.js";
import { Conflict } from "../../../packages/worker/src/collaboration.js";
import { bodyLimit } from "hono/body-limit";
import { teamCommand } from "../../../packages/core/src/team.js";
import { openTeam, type TeamConfig } from "./team.js";

export function teamApi(config: TeamConfig, init = false, wake = () => {}) {
  const control = openTeam(config, init);
  const expected = Buffer.from(`Bearer ${config.token}`);
  const app = new Hono();
  app.onError((e, c) =>
    e instanceof Conflict
      ? c.json({ error: "conflict" }, 409)
      : c.json({ error: "unavailable" }, 503),
  );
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
    c.body(`(${client.toString()})(${supported})`, 200, {
      "Content-Type": "text/javascript; charset=utf-8",
    }),
  );
  app.get("/team.css", (c) => c.body(styles, 200, { "Content-Type": "text/css" }));
  app.use("*", async (c, next) => {
    const raw = Buffer.from(c.req.header("authorization") ?? "");
    if (raw.length !== expected.length || !timingSafeEqual(raw, expected))
      return c.json({ error: "denied" }, 401);
    await next();
  });
  app.get("/capability/:actor/:transport", (c) => {
    const t = c.req.param("transport");
    if (t !== "http" && t !== "sse" && !(supported && t === "stdio"))
      return c.json({ error: "disabled" }, 403);
    return c.json({ snapshot: control.work.capability.card(c.req.param("actor"), t) });
  });
  app.post(
    "/capability/:actor/:transport/:action",
    bodyLimit({ maxSize: 16384, onError: (c) => c.json({ error: "too_large" }, 413) }),
    async (c) => {
      if (c.req.header("content-type") !== "application/json")
        return c.json({ error: "invalid" }, 415);
      const t = c.req.param("transport");
      if (t !== "http" && t !== "sse" && !(supported && t === "stdio"))
        return c.json({ error: "disabled" }, 403);
      const expected: unknown = await c.req.json();
      if (typeof expected !== "string") return c.json({ error: "invalid" }, 400);
      await control.work.capability.update(
        c.req.param("actor"),
        t,
        c.req.param("action"),
        expected,
      );
      return c.json({ ok: true });
    },
  );
  app.get("/team", (c) => c.json(control.read()));
  app.get("/skill/:actor", (c) => c.json(control.work.capability.skill(c.req.param("actor"))));
  app.post("/skill/:actor/:epoch/:mode", async (c) => {
    const mode = c.req.param("mode");
    if (c.req.header("content-type") !== "application/json" || !["on", "off"].includes(mode))
      return c.json({ error: "invalid" }, 400);
    control.work.capability.mount(c.req.param("actor"), c.req.param("epoch"), mode === "on");
    return c.json({ ok: true });
  });
  app.get("/conversation/:room/:actor", (c) =>
    c.json(control.work.show(c.req.param("room"), c.req.param("actor"))),
  );
  app.post(
    "/conversation",
    bodyLimit({ maxSize: 131072, onError: (c) => c.json({ error: "too_large" }, 413) }),
    async (c) => {
      if (c.req.header("content-type") !== "application/json")
        return c.json({ error: "invalid" }, 415);
      let change: ReturnType<typeof command>;
      try {
        change = command(
          new TextDecoder("utf-8", { fatal: true }).decode(await c.req.arrayBuffer()),
        );
      } catch {
        return c.json({ error: "invalid" }, 400);
      }
      const value = control.work.change(change);
      wake();
      return c.json(value, value.duplicate ? 200 : 202);
    },
  );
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
<main><p role="status" id="status"></p>
<form id="login" class="gate">
<div class="intro">${brand}${orbit}<small>团队协作工作台</small></div>
<div class="connect"><h1>连接你的团队</h1><p>管理 Dot、群聊和协作权限。</p>
<label>属主令牌<input type="password" autocomplete="off" required placeholder="输入属主令牌" aria-label="属主令牌"></label><button class="primary">打开团队 →</button><small>仅连接当前团队实例。</small></div></form>
<section hidden>
<aside>${brand}<button id="refresh" class="primary">${icon("M20 10a8 8 0 1 0 0 5M20 4v6h-6")}刷新团队</button>
<nav><a href="#members">${icon("M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4 21a8 7 0 0 1 16 0")}我的 Dot</a>
<a href="#rooms">${icon("M3 4h18v13H9l-6 4zM8 9h8M8 13h4")}群聊</a>
<a id="toPanel" href="#panel" hidden>当前会话与工具</a></nav>
<footer><small>团队实例</small><button id="logout">退出团队</button></footer></aside>
<div class="content"><div class="heading"><div><small>工作台　/　本机管理</small><h1>我的团队</h1></div></div>
<h2 id="members">我的 Dot</h2><form id="createDot"><input name="name" required placeholder="名称" aria-label="Dot 名称"><input name="role" required placeholder="长期委托或角色" aria-label="角色"><button class="primary">新建独立记忆域的 Dot</button></form>
<div id="dots"></div><h2 id="rooms">群聊</h2><form id="createGroup"><input name="name" required placeholder="群名" aria-label="群名"><button class="primary">建群</button></form><div id="groups"></div><div id="panel"></div></div></section></main></html>`;
const styles =
  shell +
  `
.content{max-width:1300px}
.content form{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:16px 0}
.content input{flex:1 1 180px;width:auto;margin:0}
article{margin:12px 0}
article button,#panel button{margin:5px 4px;font-size:13px}
#rooms,#panel{margin-top:32px}
#panel{overflow-wrap:anywhere}
#panel input{display:inline-block;margin:4px;width:auto}
#dots:empty::before,#groups:empty::before{display:block;padding:24px;border:1px dashed #cdccdb;border-radius:14px;text-align:center;color:var(--muted)}
#dots:empty::before{content:"还没有 Dot，填写名称和角色即可创建。"}
#groups:empty::before{content:"暂无群聊"}
:target{scroll-margin:30px}
`;

function client(stdio: boolean) {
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
  const panel = get("panel");
  new MutationObserver(() => {
    get("toPanel").hidden = !panel.childElementCount;
  }).observe(panel, { childList: true });
  type Dot = { id: string; name: string };
  let selection = 0;
  async function api(path: string, data?: unknown) {
    const response = await fetch(path, {
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      method: data === undefined ? "GET" : "POST",
      body: JSON.stringify(data),
    });
    if (!response.ok) throw Error();
    return response.json();
  }
  function fail() {
    get("status").textContent = "操作未确认，权限或版本可能已变化。请刷新团队后核对。";
  }
  function text(parent: HTMLElement, s: string) {
    const p = document.createElement("p");
    p.textContent = s;
    p.style.whiteSpace = "pre-wrap";
    parent.append(p);
  }
  async function capability(dot: Dot, transport: string) {
    const route = `/capability/${dot.id}/${transport}`;
    const ticket = ++selection;
    const { snapshot } = await api(route);
    const skill = await api(`/skill/${dot.id}`);
    if (ticket !== selection) return;
    panel.replaceChildren();
    const card = JSON.parse(snapshot);
    text(panel, `能力管理 · ${dot.name} · ${transport}`);
    text(panel, `系统技能 · ${skill.description} 发送 /check 按需加载。`);
    button(
      panel,
      skill.enabled ? "停用核对" : "启用核对",
      () =>
        void api(`/skill/${dot.id}/${skill.epoch}/${skill.enabled ? "off" : "on"}`, {})
          .then(() => capability(dot, transport))
          .catch(fail),
    );
    text(
      panel,
      "个人配置仅限本机受控样例。外部 CLI 默认关闭。首次同意仅允许启动与发现，每次调用另行批准。",
    );
    text(panel, JSON.stringify(JSON.parse(card.target), null, 2));
    if (card.current) {
      text(
        panel,
        `当前状态 ${card.current.state} · ${card.current.transport} · ${card.current.epoch}`,
      );
      if (card.current.manifest) text(panel, card.current.manifest);
    }
    function action(label: string, name: string) {
      button(panel, label, () => {
        if (ticket !== selection) return;
        void api(`${route}/${name}`, snapshot)
          .then(() => {
            if (ticket === selection) return capability(dot, transport);
          })
          .catch(fail);
      });
    }
    action("同意本次配置并发现清单", "consent");
    if (card.current?.state === "discovered" && card.current.transport === transport)
      action("确认上述工具清单", "confirm");
    if (card.current && card.current.state !== "revoked") action("撤销当前授权", "revoke");
    panel.scrollIntoView();
  }
  async function conversation(room: string, dot: Dot, members: Dot[], name: string) {
    const ticket = ++selection;
    const { goals, records } = await api(`/conversation/${room}/${dot.id}`);
    if (ticket !== selection) return;
    panel.replaceChildren();
    const group = room !== dot.id;
    text(panel, `${(group ? `群聊 · ${name} / ` : "私聊 · ") + dot.name} · ${dot.id.slice(0, 8)}`);
    const refresh = () => conversation(room, dot, members, name);
    button(panel, "刷新会话", () => void refresh().catch(fail));
    const entry = document.createElement("textarea");
    entry.placeholder = group ? "以属主身份向当前群成员发布原始观测" : "发送私聊消息";
    entry.rows = 3;
    entry.style.width = "100%";
    function quota(label: string) {
      const cap = document.createElement("input");
      cap.type = "number";
      cap.min = "0";
      cap.max = "10000";
      cap.value = "0";
      const field = document.createElement("label");
      field.append(label, cap);
      panel.append(field);
      return cap;
    }
    panel.append(entry);
    const cap = quota("本次委托写提议总额");
    const limits = members.map((m) => ({
      id: m.id,
      input: quota(`${m.name} · ${m.id.slice(0, 8)} 上限`),
    }));

    let submitting = false;
    async function submit(body: Record<string, unknown>) {
      if (ticket !== selection || submitting) return;
      submitting = true;
      try {
        await api("/conversation", { ...body, key: crypto.randomUUID() });
        if (ticket === selection) await refresh();
      } catch {
        fail();
      }
    }
    button(
      panel,
      group ? "发布到当前群并指派" : "发送",
      () =>
        void submit({
          action: "send",
          version,
          actor: dot.id,
          room,
          text: entry.value,
          cap: Number(cap.value),
          limits: JSON.stringify(
            Object.fromEntries(limits.map((m) => [m.id, Number(m.input.value)])),
          ),
        }),
    );
    for (const p of records) {
      const label =
        p.kind === "judgment" ? "判断" : p.kind === "excerpt" ? "已授权片段" : "原始观测";
      text(panel, `${label} · ${p.actor.slice(0, 8)} · ${p.id}\n${p.text}`);
    }
    for (const g of goals.reverse()) {
      const row = document.createElement("article");
      panel.append(row);
      text(
        row,
        `委托 ${g.id.slice(0, 8)} · ${g.actor.slice(0, 8)} · ${g.state} ｜ 步骤 ${g.steps}/12 ｜ 已用提议 ${g.spent}/${g.cap} ｜ 当前 Dot 已用 ${g.actorSpent}/${g.actorCap} ｜ 认领截止 ${new Date(g.claimUntil).toLocaleTimeString()}`,
      );
      const detail = document.createElement("details");
      row.append(detail);
      const title = document.createElement("summary");
      title.textContent = "团队动态与交接凭证";
      detail.append(title);
      for (const event of g.events)
        text(detail, `${event.action} · ${event.actor}\n${event.payload}`);
      if (g.delivery) text(row, `交付 ${g.delivery.state}`);
      if (["cancelled", "done", "unknown"].includes(g.state)) continue;
      const act = (action: string, args = {}) =>
        void submit({ goal: g.id, version: g.version, action, ...args });
      if (group && g.state !== "paused") {
        for (const next of members) {
          const expired = g.state === "unclaimed" || Date.now() >= g.claimUntil;
          if (!expired && g.actor === next.id) continue;
          button(
            row,
            `${(expired ? "接手 " : "交给 ") + next.name} · ${next.id.slice(0, 8)}`,
            () => {
              const reason = prompt("交接原因（群内可见）");
              if (reason) act(expired ? "take" : "assign", { actor: next.id, text: reason });
            },
          );
        }
      }
      if (g.actor !== dot.id) continue;
      if (g.state === "offered") button(row, "确认接手", () => act("accept"));
      else if (g.state === "paused") button(row, "继续", () => act("resume"));
      else if (g.state !== "unclaimed") button(row, "暂停", () => act("pause"));
      if (g.state === "answered") {
        if (group)
          button(row, "重新授权原始片段", () => {
            const source = prompt("原始观测完整编号");
            const value = prompt("仅发布选定的原文片段给当前群成员");
            if (source && value && confirm(`确认发布到当前群？\n${value}`))
              act("publish", { source, text: value });
          });
        if (g.spent < g.cap && g.actorSpent < g.actorCap)
          for (const tool of g.im ? ["reply", "inspect", "record"] : ["inspect", "record"])
            button(row, `提议 ${tool}`, () => {
              const value = prompt(
                tool === "reply" ? "输入原渠道回复的精确内容" : "输入本机 MCP 样例参数",
              );
              if (value) act("propose", { tool, text: value });
            });
      }
      if (g.card) {
        text(row, `精确批准内容\n${g.card.body}\n${g.card.digest}`);
        button(row, "批准上述精确内容", () => act("approve", { digest: g.card.digest }));
        button(row, "拒绝", () => act("reject", { digest: g.card.digest }));
      }
      button(row, "取消委托", () => act("cancel"));
    }
    panel.scrollIntoView();
  }
  async function update(change?: Record<string, string | number | null>) {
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
        groups: {
          id: string;
          name: string;
          tools: number;
          mention: number | null;
          generation: number;
          epoch: string | null;
        }[];
        references: { room: string; source: string }[];
        guests: { room: string; platform: string; tenant: string; subject: string }[];
        members: { room: string; dot: string }[];
      };
      version = state.version;
      selection++;
      panel.replaceChildren();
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
          (d.enabled ? " · 本地模型" : " · 已停用");
        if (d.enabled) {
          button(row, "编辑", () => {
            const name = prompt("Dot 名称", d.name);
            const role = prompt("长期委托或角色", d.role);
            if (name && role) void update({ action: "configure", id: d.id, name, role });
          });
          button(row, "私聊", () => void conversation(d.id, d, [], d.name).catch(fail));
          for (const t of stdio ? ["http", "sse", "stdio"] : ["http", "sse"])
            button(row, `能力 · ${t}`, () => void capability(d, t).catch(fail));
        }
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
          if (member)
            button(
              row,
              `@${d.name} · ${d.id.slice(0, 8)}`,
              () =>
                void conversation(
                  g.id,
                  d,
                  state.dots.filter((v) =>
                    state.members.some((m) => m.room === g.id && m.dot === v.id),
                  ),
                  g.name,
                ).catch(fail),
            );
          button(
            row,
            `${(member ? "移除 " : "邀请 ") + d.name} · ${d.id.slice(0, 8)}`,
            () => void update({ action: member ? "remove" : "join", id: g.id, dot: d.id }),
          );
        }
        button(row, "邀请只读成员", () => {
          const platform = prompt("渠道 feishu / telegram / dingtalk");
          const tenant = prompt("租户标识");
          const subject = prompt("渠道成员标识，仅使用合成值");
          if (platform && tenant && subject)
            void update({ action: "inviteGuest", id: g.id, platform, tenant, subject });
        });
        for (const guest of state.guests.filter((v) => v.room === g.id)) {
          const { platform, tenant, subject } = guest;
          button(
            row,
            `移除 ${platform} / ${tenant} / ${subject}`,
            () => void update({ action: "removeGuest", id: g.id, platform, tenant, subject }),
          );
        }
        button(
          row,
          g.tools ? "停用群工具" : "允许已授权的群工具",
          () =>
            void update({ action: "roomPolicy", id: g.id, setting: g.tools ? "block" : "allow" }),
        );
        if (g.mention !== null)
          button(
            row,
            g.mention ? "允许默认 Dot 自动回复" : "仅响应 @",
            () =>
              void update({
                action: "roomPolicy",
                id: g.id,
                setting: g.mention ? "automatic" : "mention",
                generation: g.generation,
                epoch: g.epoch,
              }),
          );
        button(row, "添加已发布资料引用", () => {
          const source = prompt("输入本群当前可见的原始观测或已授权片段编号");
          if (source) void update({ action: "attach", id: g.id, source });
        });
        for (const ref of state.references.filter((v) => v.room === g.id))
          button(
            row,
            `移除引用 ${ref.source}`,
            () => void update({ action: "detach", id: g.id, source: ref.source }),
          );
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
