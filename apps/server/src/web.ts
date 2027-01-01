import { brand, orbit, icon, shell } from "./shell.js";
import type { Hono } from "hono";
import { client } from "./client.js";

export function web(app: Hono) {
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    const origin = c.req.header("origin");
    if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: "denied" }, 403);
    await next();
  });
  app.get("/", (c) => c.html(html));
  app.get("/app.css", (c) => c.body(css, 200, { "content-type": "text/css;charset=utf-8" }));
  app.get("/app.js", (c) =>
    c.body(`(${client.toString()})()`, 200, {
      "content-type": "text/javascript;charset=utf-8",
    }),
  );
}
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>委托工作台 · EverDot</title><link rel="stylesheet" href="/app.css"><script defer src="/app.js"></script></head>
<body>
<main>
<div role="alert" hidden id="error"></div>
<section id="login" class="gate">
<div class="intro">${brand}${orbit}<small>个人智能工作台</small></div>
<div class="connect"><h1>连接你的 Dot</h1>
<p>安排跟进、确认待办，查看每次交付。</p>
<form id="access" autocomplete="off"><label>本机访问令牌<input id="token" type="password" required autocomplete="off" placeholder="输入 EVERDOT_TOKEN"></label>
<button class="primary">连接工作台 →</button></form>
<small>令牌仅用于当前页面，关闭后需重新输入。</small></div>
</section>
<section id="board" hidden>
<aside>${brand}
<button id="new" class="primary">${icon("M12 5v14M5 12h14")}新建委托</button>
<nav id="filters" aria-label="委托分类">
<button data-filter="all">${icon("M3 4h7v7H3zM14 4h7v7h-7zM3 15h7v6H3zM14 15h7v6h-7z")}<strong>全部委托</strong><span></span></button>
<button data-filter="pending">${icon("M3 13l3-9h12l3 9v7H3zM3 13h5l2 3h4l2-3h5")}<strong>等我处理</strong><span></span></button>
<button data-filter="active">${icon("M12 3a9 9 0 1 0 9 9M12 7v5l3 2M17 4l2 2")}<strong>进行中</strong><span></span></button>
<button data-filter="closed">${icon("M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9M8 12l3 3 5-6")}<strong>已结束</strong><span></span></button>
<button data-filter="delivered">${icon("M3 5h7l2 2h9v13H3zM8 13h8")}<strong>已送达</strong><span></span></button>
</nav>
<nav id="memory" hidden aria-label="记忆"><button id="workspace">工作区记忆</button><button id="personal">个人记忆</button></nav>
<footer><small id="mode">本机工作台</small><small id="presence" role="status">未连接</small><button hidden id="logout">断开连接</button></footer>
</aside>
<div class="content">
<div class="heading"><div><small>工作台　/　私聊</small><h1 id="title">全部委托</h1></div>
<input type="search" id="search" placeholder="搜索委托目标…" aria-label="搜索委托目标" autocomplete="off"></div>
<div id="memoryPanel" hidden><button id="clearMemory">收起记忆</button><article id="notes" hidden></article></div>
<div id="welcome" hidden>${orbit}<h2>今天想让 Dot 跟进什么？</h2>
<form id="compose"><textarea rows="3" id="draft" required aria-label="委托目标" placeholder="描述你的目标，例如整理本周项目进展…"></textarea>
<div class="heading"><small>下一步可设置时间和执行上限</small><button class="primary">设置委托 →</button></div></form>
</div>
<div id="layout"><div id="list"></div><article id="details"></article></div>
</div>
</section></main>
<dialog id="editor"><form id="create" autocomplete="off">
<div class="heading"><h2>新建委托</h2><button id="close" type="button">关闭</button></div>
<label>跟进目标<textarea required id="objective" rows="3" placeholder="例如，跟进项目周报"></textarea></label>
<label>首次跟进时间（本地时间）<input type="datetime-local" step="1" id="due"></label><small>留空立即安排。每期到期入箱后限时 30 分钟。</small>
<div id="browserForm" hidden><label>合成活动<select id="activityId"><option value="garden">花园 · garden</option><option value="museum">博物馆 · museum</option></select></label>
<label class="check"><input type="checkbox" id="register">第二期复核后申请报名</label>
<div hidden id="registration"><div class="pair"><label>报名身份<select id="alias"><option>guest</option><option>visitor</option></select></label>
<label>时段<select id="slot"><option value="am">上午</option><option value="pm">下午</option></select></label></div>
<small>只在隔离测试站报名。填写和提交前需单独批准，变更后需新建委托。</small></div>
<small>每期查询一次，保存活动说明和标题截图。仅使用合成信息。</small></div>
<div class="pair"><label id="countLabel">跟进期数<input type="number" id="count" value="1" min="1" max="10000" required></label>
<label>执行次数上限<input type="number" id="runs" value="10" min="1" max="10000" required></label></div>
<div hidden id="multi"><label>下期间隔（秒）<input type="number" id="interval" min="1" value="3600" required></label>
<label class="check" id="between"><input id="confirm" type="checkbox">每次确认进度后再安排下一期</label></div>
<label id="recallLabel" hidden class="check"><input id="recall" type="checkbox">跟进时使用已授权的记忆</label>
<div hidden id="private"><label class="check"><input id="save" type="checkbox">末期经审批后保存私有文本</label>
<label hidden id="textLabel">仅输入合成文本<textarea id="text" rows="3"></textarea></label></div>
<p id="validation" role="alert"></p><button class="primary">创建委托</button></form></dialog>
<dialog id="proof"><h2>委托成果</h2><pre id="proofText"></pre><button id="dismiss">关闭</button></dialog>
</body></html>`;
const css =
  shell +
  `
#filters strong{font-weight:inherit}
#filters span{margin-left:auto;font-size:12px;font-variant-numeric:tabular-nums}
#filters button{margin:2px 0}
#memory{border-top:1px solid var(--line);padding-top:12px}
#memoryPanel{margin-bottom:20px}#memoryPanel:has(#notes[hidden]){display:none}
#search{width:min(100%,270px);font-size:14px}
#layout{display:grid;grid-template-columns:minmax(220px,31%) minmax(0,1fr);gap:22px;align-items:start}
#layout:has(.empty){grid-template-columns:1fr}
#list{display:grid;gap:9px;max-height:calc(100vh - 155px);overflow:auto}
#list button{text-align:left;padding:16px;width:100%;overflow:hidden;border-radius:14px;border-color:var(--line)}
#list b{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin:7px 0;font-size:15px}
#list .chosen{background:#f3f0ff;border-color:#9989ef;color:#302562}
em{font:600 12px/1.8 system-ui;display:inline-block;padding:2px 10px;color:#146455;background:#def6ed;border-radius:20px}
.attention{background:#fff0d4;color:#80500f}
pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:240px;overflow:auto;background:#f5f5fa;border-radius:8px;padding:12px}
dialog{margin:auto;width:min(94%,510px);max-height:92vh;color:inherit}
dialog::backdrop{background:#18153766;backdrop-filter:blur(3px)}
dialog form{display:grid;gap:15px}
dialog .heading{margin:0}
.pair>*{flex:1}
.check{display:flex;gap:8px;align-items:center;margin:10px 0}
.check input{width:auto;margin:0}
details{margin-top:16px}
summary{cursor:pointer;color:var(--accent)}
canvas{display:block;width:100%;height:auto}
.empty,#welcome{text-align:center}
#welcome{max-width:670px;margin:6vh auto}
#welcome .orbit{width:215px;margin:auto}
#welcome h2{font-size:clamp(21px,3vw,30px)}
#compose{margin-top:25px;border:1px solid var(--line);border-radius:20px;background:white;box-shadow:0 8px 32px #5143910d;padding:14px}
#compose textarea{margin:0;border:none;resize:vertical}
#compose .heading{margin:12px 0 0}
@media(max-width:800px){
#layout{grid-template-columns:1fr}
#list{max-height:225px}
#filters{gap:4px}
#filters button{gap:6px}
#filters svg{display:none}
#search{width:100%}
}
`;
