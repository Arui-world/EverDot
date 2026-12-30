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
<header><nav><b><i></i>EverDot</b><span id="mode">本机工作台</span><span id="presence">未连接</span><button hidden id="logout">断开</button></nav></header>
<main>
<div role="alert" hidden id="error"></div>
<section id="login">
<div class="mark"><i></i></div><h1>连接你的 Dot</h1>
<p>查看委托进度、确认待办并审批写入。</p>
<form id="access" autocomplete="off"><label>本机访问令牌<input id="token" type="password" required autocomplete="off" placeholder="输入 EVERDOT_TOKEN"></label>
<button class="primary">连接工作台</button></form>
<small>令牌仅用于当前页面，关闭后需重新输入。</small>
</section>
<section id="board" hidden>
<div class="heading"><div><small>工作台 / 私聊</small><h1>我的委托</h1></div><button id="new" class="primary">＋ 新建委托</button></div>
<div id="memory" hidden><div class="actions"><button id="workspace">工作区记忆</button><button id="personal">个人记忆</button><button id="clearMemory">收起</button></div><article id="notes" hidden></article></div>
<div id="filters"><button data-filter="all">全部</button><button data-filter="pending">等我处理</button><button data-filter="active">进行中</button><button data-filter="closed">已结束</button></div>
<div id="layout"><div id="list"></div><article id="details"></article></div>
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
const css = `
:root{font:15px/1.6 system-ui,"Microsoft YaHei",sans-serif;color:#172e2c;background:#f5f6f2;--teal:#126859;--line:#dce2dc;--muted:#566b66}
*{box-sizing:border-box}body,h1,h2,p{margin:0}[hidden]{display:none!important}h1{font-size:30px;letter-spacing:-.03em}h2{font-size:21px}h3{font-size:15px;margin:20px 0 7px}p,small{color:var(--muted)}small{font-size:13px}header{background:#113d36;color:#fff}nav,main{max-width:1120px;margin:auto;padding:0 28px}nav,.heading,.pair,.actions{display:flex;align-items:center;gap:12px}nav{height:68px;font-size:13px}nav b{display:flex;align-items:center;font-size:21px;letter-spacing:-.04em;gap:11px}nav button{background:transparent;color:white;border-color:#ffffff47}i{width:16px;height:16px;background:#b9eb92;border-radius:50%;display:inline-block;box-shadow:5px -4px 0 -1px #71b392}#mode{border-left:1px solid #ffffff55;padding-left:15px;color:#cde0db}#presence{margin-left:auto}main{padding-top:40px;padding-bottom:60px}#login,article,dialog,.empty{background:white;border:1px solid var(--line);border-radius:18px;padding:30px}#login,dialog{width:min(100%,460px);margin:7vh auto;box-shadow:0 15px 55px #1a45370a}#login p{margin:5px 0 26px}.mark{background:#113d36;width:46px;height:46px;border-radius:14px;display:grid;place-items:center;margin-bottom:22px}form{display:grid;gap:15px}label{display:block;font-weight:550;font-size:14px}input,textarea,button{font:inherit;color:inherit;background:white;padding:10px 13px;border:1px solid #cdd8d2;border-radius:9px}button{cursor:pointer;font-weight:550;padding:8px 15px}button:hover{border-color:var(--teal);box-shadow:0 2px 7px #1233}button:disabled{opacity:.5;cursor:wait}.primary{background:var(--teal);color:white;border-color:var(--teal)}.primary:hover{background:#0b5246}.danger,#validation{color:#a63822}input,textarea{display:block;width:100%;margin-top:6px;font-weight:400}textarea{resize:vertical}.check{display:flex;gap:8px;align-items:center;margin:10px 0}.check input{width:auto;margin:0}#login small{display:block;margin-top:18px}.heading{justify-content:space-between}#filters{display:flex;gap:6px;margin:24px 0 20px;flex-wrap:wrap}#filters button{background:transparent;border-color:transparent;color:var(--muted)}#filters .chosen{background:#d8eae0;color:#134c43}#layout{display:grid;grid-template-columns:minmax(240px,34%) minmax(0,1fr);gap:22px;align-items:start}#list{display:grid;gap:10px}#list button{text-align:left;padding:17px;width:100%;overflow:hidden}#list b{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin:8px 0}#list .chosen{border-color:var(--teal);box-shadow:inset 3px 0 var(--teal)}em{font:600 12px/1.8 system-ui;display:inline-block;padding:2px 10px;color:#145d4c;background:#e0f1e7;border-radius:20px}.attention{background:#fff0d4;color:#80500f}.actions{flex-wrap:wrap;margin:16px 0}article{overflow-wrap:anywhere}article h2{margin:12px 0;white-space:pre-wrap}article section{border-top:1px solid var(--line);margin-top:20px;padding-top:14px}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:240px;overflow:auto;background:#f2f5f0;border-radius:8px;padding:12px}#error{background:#ffeddc;color:#7c3a15;border-radius:9px;padding:12px;margin-bottom:20px}dialog{margin:auto;max-height:92vh;color:inherit}dialog::backdrop{background:#112d2966}.pair>*{flex:1}details{margin-top:16px}summary{cursor:pointer;color:var(--teal)}.empty{color:var(--muted);text-align:center}#layout:has(.empty){grid-template-columns:1fr}
select{display:block;width:100%;margin-top:6px;padding:10px;border:1px solid var(--line);border-radius:9px;color:inherit;background:white;font:inherit}canvas{display:block;width:100%;height:auto}
@media(max-width:720px){nav,main{padding-left:16px;padding-right:16px}main{padding-top:24px}#layout{grid-template-columns:1fr}#list{max-height:260px;overflow:auto}article,#login,dialog{padding:20px}#mode{display:none}h1{font-size:25px}#filters button{padding:7px}nav{height:58px}}
`;
