// Served as one self-contained function. No server state is interpolated.
type Step = {
  event?: string;
  ordinal: number;
  approval?: string;
  decision?: string;
  expires: number;
  digest?: string;
  record?: string;
  deadline: number;
  created: number;
  due: number;
  effect?: string;
  modelState?: string;
  evidence?: string;
  status: string;
  claims: number;
};
type Goal = {
  id: string;
  objective: string;
  label: string;
  state: string;
  ordinal: number;
  count: number;
  revision: number;
  reason?: string;
  todo?: string;
  result: string;
  due?: number;
  steps: Step[];
  objects?: { period: number; key: string; type: string; digest: string }[];
  budget: Record<string, { limit: number; used: number; reserved: number; remaining: number }>;
  delivery?: string;
  answer?: string;
  restricted?: boolean;
  blocked?: boolean;
  active: boolean;
  integrity: boolean;
};
export function client() {
  const el = (id: string) => document.getElementById(id) as HTMLElement;
  const input = (id: string) => el(id) as HTMLInputElement;
  const modal = (id: string) => el(id) as HTMLDialogElement;
  const when = (n: number) => new Date(n).toLocaleString("zh-CN", { hour12: false });
  let token = "",
    selected = "",
    browser = false,
    filter = "all",
    epoch = 0,
    busy = false,
    last = "",
    creationKey = crypto.randomUUID();
  const pending = (g: Goal) =>
    !g.restricted && (g.todo || g.steps.at(-1)?.decision === "pending" || g.blocked);
  const closed = (g: Goal) => ["stopped", "completed", "cancelled"].includes(g.state);
  const badge = (g: Goal) =>
    g.restricted
      ? "权限已变更"
      : g.blocked
        ? "等待核查"
        : g.state === "paused"
          ? g.label
          : g.state === "waiting_approval"
            ? "等待审批"
            : g.state === "waiting_input"
              ? "等待确认"
              : g.due
                ? "已安排"
                : g.state === "cancelled"
                  ? "已取消"
                  : g.label;
  const presence: Record<string, string> = {
    active: "执行中",
    blocked: "需核查",
    waiting: "等待中",
    queued: "已入队",
    scheduled: "已安排",
    idle: "空闲",
  };
  const reason: Record<string, string> = {
    denied: "已拒绝",
    revoked: "已撤回",
    timeout: "运行超时",
    expired: "审批过期",
    cancelled: "用户取消",
    cost: "预算已用尽",
    steps: "步骤已用尽",
    dispatch: "本期浏览器次数已用尽",
    conditions_changed: "活动条件已变化，请核对最新条件后重新委托。",
    station_refused: "站点已拒绝，原键不能再次报名。",
    runs: "执行次数已用尽",
    time_overflow: "时间超出范围",
    authority: "授权失效",
    memory_changed: "接收前记忆已变化，本次跟进已停止。请核对后重新委托。",
  };
  function add(parent: HTMLElement, tag: string, text = "", cls = "") {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = cls;
    parent.append(node);
    return node;
  }
  function error(message = "") {
    el("error").textContent = message;
    el("error").hidden = !message;
  }
  // Track the owner from request start, independently of the list selection.
  let proof: { goal: string } | undefined;
  function clearProof() {
    proof = undefined;
    modal("proof").close();
    el("proofText").replaceChildren();
  }
  function beginProof(goal: string) {
    const request = { goal };
    proof = request;
    return () => proof === request;
  }
  function disconnect() {
    clearNotes();
    input("search").value = input("draft").value = "";
    filter = "all";
    for (const b of categories) b.querySelector("span")?.replaceChildren();
    epoch++;
    token = "";
    browser = false;
    input("token").value = "";
    selected = "";
    last = "";
    busy = false;
    el("login").hidden = false;
    el("logout").hidden = true;
    el("board").hidden = true;
    el("details").replaceChildren();
    el("list").replaceChildren();
    creationKey = crypto.randomUUID();
    el("presence").textContent = "未连接";
    el("mode").textContent = "本机工作台";
    modal("editor").close();
    clearProof();
    (el("create") as HTMLFormElement).reset();
    error();
  }
  async function api(path: string, body?: unknown) {
    const session = epoch;
    const response = await fetch(path, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (session !== epoch) throw Error("已断开");
    if (response.status === 401) {
      disconnect();
      throw Error("令牌无效或访问权限已撤销");
    }
    if (!response.ok)
      throw Error(
        response.status === 409
          ? "状态已更新，请核对后再操作。"
          : response.status === 400
            ? "请检查内容、期数和额度。"
            : "请求失败，请核对服务状态。",
      );
    const data = await response.json();
    if (session !== epoch) throw Error("已断开");
    return data;
  }
  function button(
    parent: HTMLElement,
    title: string,
    work: () => Promise<void>,
    cls = "",
    reload = true,
  ) {
    const b = add(parent, "button", title, cls) as HTMLButtonElement;
    b.onclick = async () => {
      b.disabled = true;
      try {
        await work();
        if (!reload) return;
        await refresh(true);
      } catch (e) {
        error(e instanceof Error ? e.message : "操作失败");
      } finally {
        b.disabled = false;
      }
    };
    return b;
  }
  let panel = 0;
  function clearNotes() {
    panel++;
    el("notes").replaceChildren();
    el("notes").hidden = true;
  }
  el("clearMemory").onclick = clearNotes;
  for (const domain of ["workspace", "personal"]) {
    el(domain).onclick = () => openNotes(domain).catch(() => error("无法读取记忆。"));
  }
  async function openNotes(domain: string) {
    clearNotes();
    const stamp = panel,
      base = `/memory/${domain}`,
      personal = domain === "personal";
    const data = await api(`${base}/changes`);
    if (panel !== stamp) return;
    const box = el("notes");
    box.hidden = false;
    add(box, "h2", personal ? "个人记忆" : "工作区记忆");
    const query = add(box, "input", "") as HTMLInputElement;
    query.placeholder = "检索笔记";
    const result = document.createElement("section");
    const display = (obj: unknown) => {
      result.replaceChildren();
      add(result, "pre", JSON.stringify(obj, null, 2));
    };
    const browse = async (layer: string) => {
      const rows = await api(`${base}/search`, { query: query.value, layer });
      result.replaceChildren();
      if (!rows.length) add(result, "p", "无匹配记录");
      for (const r of rows) {
        add(result, "pre", r.text);
        if (layer === "notes") button(result, "查看版本与授权", () => show(r.id));
        else add(result, "small", `来源 ${r.id}`);
      }
    };
    button(box, "搜索", () => browse("notes"));
    if (!personal) button(box, "搜索聊天与跟进", () => browse("history"));
    const topic = add(box, "input", "") as HTMLInputElement;
    topic.placeholder = "主题";
    const body = add(box, "textarea", "") as HTMLTextAreaElement;
    body.placeholder = "要记住的合成资料";
    const category = add(box, "select", "") as HTMLSelectElement;
    for (const [key, name] of Object.entries({
      fact: "事实",
      decision: "决策",
      experience: "经验",
      followup: "待跟进",
    }))
      category.add(new Option(name, key));
    const source = add(box, "input", "") as HTMLInputElement;
    source.placeholder = "来源事件 ID，留空表示本人提供";
    source.hidden = personal;
    const reason = add(box, "input", "") as HTMLInputElement;
    reason.placeholder = "操作原因";
    const key = () => crypto.randomUUID();
    const change = async (action: string, extra: object, id?: string, expectedRevision = 0) => {
      await api(`${base}/changes`, {
        action,
        key: key(),
        reason: reason.value || "属主操作",
        id,
        expectedRevision,
        ...extra,
      });
      if (panel === stamp) await openNotes(domain);
    };
    const fields = () => ({
      topic: topic.value,
      text: body.value,
      category: category.value,
      observed: Date.now(),
      source: personal ? "owner" : source.value || "owner",
    });
    button(box, "提交新笔记", () => change("create", fields()), "primary");
    button(box, "刷新审批与交付", () => openNotes(domain));
    box.append(result);
    async function show(id: string) {
      const note = await api(`${base}/notes/${id}`);
      display(note);
      if (note.shared) return;
      const act = (action: string, args = {}) => change(action, args, id, note.revision);
      button(result, "查看同主题", async () => display(await api(`${base}/topics/${id}`)));
      button(result, "将上方表单作为修订提交", () => act("revise", fields()));
      button(
        result,
        "遗忘",
        async () => {
          if (confirm("立即停止使用。拒绝或超时仍保持禁用，批准后不可恢复。")) await act("forget");
        },
        "danger",
      );
      if (personal) {
        for (const purpose of ["display", "inject", "both"])
          button(
            result,
            "授权 24 小时 · " +
              ({ display: "展示", inject: "跟进", both: "展示及跟进" } as Record<string, string>)[
                purpose
              ],
            () => act("grant", { purpose, expires: Date.now() + 86400000 }),
          );
        for (const g of note.grants)
          button(result, `撤销 ${g.id}`, async () => {
            await api(`${base}/grants/${g.id}/revoke`, { key: key(), expectedRevision: 1 });
            await show(id);
          });
      } else if (note.status === "active") {
        button(result, "降级并保留普通检索", () =>
          act("demote", { rules: data.rules, retain: true }),
        );
        button(result, "纠错撤回", () => act("withdraw", { rules: data.rules }));
      } else
        button(result, "已核验，晋升 7 天", () =>
          act("promote", {
            rules: data.rules,
            verified: true,
            text: body.value || note.text,
            expires: Date.now() + 7 * 86400000,
          }),
        );
    }
    for (const item of data.items) {
      const section = add(box, "section", "");
      add(section, "small", `${item.note} · ${item.decision ?? item.state}`);
      if (item.state !== "revoked") button(section, "查看笔记", () => show(item.note));
      button(section, "交付状态", async () => display(await api(`${base}/changes/${item.event}`)));
      if (item.approval)
        button(section, "核对审批", async () => {
          const path = `${base}/approvals/${item.approval}`;
          const card = await api(path);
          display(card);
          const decide = async (action: string) => {
            await api(`${path}/decisions`, {
              action,
              key: key(),
              revision: card.revision,
              digest: card.digest,
            });
            if (panel === stamp) await openNotes(domain);
          };
          if (card.state === "pending") {
            if (card.details) button(result, "批准此变更", () => decide("approve"), "primary");
            button(result, "拒绝", () => decide("deny"));
          }
          if (card.state === "approved") button(result, "撤回批准", () => decide("revoke"));
        });
    }
  }
  async function detail(g: Goal, view: number) {
    const box = document.createElement("div");
    add(box, "em", badge(g), pending(g) ? "attention" : "");
    if (g.restricted) {
      add(
        box,
        "p",
        g.label +
          (g.delivery === "delivered"
            ? " · 曾送达"
            : g.delivery === "blocked_authority"
              ? " · 交付已封存"
              : ""),
      );
      add(box, "p", "原授权已失效，无法查看内容或重新投递。");
      el("details").replaceChildren(box);
      return;
    }
    add(box, "h2", g.objective);
    add(
      box,
      "p",
      "第 " +
        g.ordinal +
        " / " +
        g.count +
        " 期 · " +
        (g.result === "browser_register"
          ? "合成活动报名"
          : g.result === "browser_read"
            ? "合成活动查询"
            : g.result === "memory"
              ? "记忆跟进"
              : g.result === "record"
                ? "跟进记录"
                : "跟进记录与私有文本"),
    );
    if (g.due != null)
      add(box, "p", `${g.state === "paused" ? "暂停前计划" : "下次跟进"} ${when(g.due)}`);
    if (g.reason) add(box, "p", reason[g.reason] ?? g.reason);
    if (!g.integrity) add(box, "p", "记录或成果无法核验，已停止展示。", "danger");
    if (g.state === "paused" && g.active) add(box, "p", "暂停已受理，正在等待在途操作结束。");
    if (g.blocked) add(box, "p", "请先核对账本与回执，勿重复提交。", "danger");
    const step = g.steps.at(-1);
    const actions = add(box, "div", "", "actions");
    function act(action: string, extra = {}) {
      return api(`/goals/${g.id}/actions`, {
        action,
        key: crypto.randomUUID(),
        revision: g.revision,
        ...extra,
      });
    }
    if (!closed(g)) {
      if (g.state === "waiting_input" && step)
        button(
          actions,
          "确认本期进度",
          () => act("confirm", { ordinal: g.ordinal, todo: g.todo, digest: step.digest }),
          "primary",
        );
      if (g.state === "paused") button(actions, "恢复", () => act("resume"), "primary");
      else button(actions, "暂停", () => act("pause"));
      button(
        actions,
        "取消委托",
        async () => {
          if (confirm("取消后不会继续执行。已经发出的操作仍需核对。")) await act("cancel");
        },
        "danger",
      );
    }
    if (step?.approval && ["pending", "approved"].includes(step.decision ?? "")) {
      const c = await api(`/approvals/${step.approval}`);
      if (c.goal !== g.id || c.ordinal !== g.ordinal || c.id !== step.approval)
        throw Error("审批关联不一致");
      const section = add(box, "section");
      add(section, "h3", browser ? "核对报名 · 仅提交一次" : "核对私有文本 · 仅创建一次");
      if (browser) {
        const form = JSON.parse(c.text);
        add(section, "p", `${form.activity} · ${form.alias}（${form.subject}） · ${form.time}`);
        add(
          section,
          "p",
          `条件版本 ${form.version} · 表单版本 ${form.form} · 提交后在合成站点占用一个名额。`,
        );
        add(section, "small", "请核对下方字段和时段。页面内容不可信，不能更改审批范围。");
      }
      add(section, "p", `${c.principal} · ${c.dot} · ${c.tool} v${c.version} · ${c.bytes} 字节`);
      add(section, "small", `第 ${c.ordinal} 期 · ${c.scope} · 委托 ${c.goal}`);
      add(section, "small", `目标 ${c.target} · ${when(c.expires)} 截止`);
      add(section, "pre", c.text);
      const more = add(section, "details");
      add(more, "summary", "转义内容与审批摘要");
      add(more, "pre", `${c.escaped}\n${c.digest}`);
      const group = add(section, "div", "", "actions");
      const decide = (action: string) =>
        api(`/approvals/${c.id}/decisions`, {
          action,
          revision: c.revision,
          digest: c.digest,
          key: crypto.randomUUID(),
        });
      if (c.state === "pending") {
        if (g.state !== "paused") button(group, "批准本次写入", () => decide("approve"), "primary");
        button(group, "拒绝", () => decide("deny"), "danger");
      } else if (c.state === "approved")
        button(group, "撤回批准", () => decide("revoke"), "danger");
    }
    if (step?.modelState === "unknown")
      add(box, "p", "模型请求是否送达尚未确定，保留额度。", "danger");
    if (step?.modelState === "unpriced") add(box, "p", "模型用量未核实，保留费用预留。", "danger");
    if (step?.effect)
      add(
        box,
        "p",
        "执行回执 · " +
          (
            {
              inflight: "在途，可能已发生",
              unknown: "未知，等待对账",
              not_applied: "站点已拒绝，未报名",
              confirmed: "已核验",
              closed: "已失效",
              ready: "待执行",
            } as Record<string, string>
          )[step.effect],
      );
    if (step?.effect === "unknown")
      button(box, "申请对账", () =>
        api(`/approvals/${step.approval}/reconcile`, { key: crypto.randomUUID() }),
      );
    if (g.answer) add(box, "h3", g.answer);
    if (g.delivery)
      add(
        box,
        "p",
        "交付 · " +
          (
            {
              awaiting: "待投递",
              delivered: "已送达",
              failed: "失败",
              blocked_integrity: "证据异常",
              blocked_authority: "授权失效",
            } as Record<string, string>
          )[g.delivery],
      );
    if (!browser && step?.evidence)
      button(box, "查看私有成果", async () => {
        const current = beginProof(g.id);
        const e = await api(`/evidence/${step.evidence}`);
        if (!current()) return;
        el("proofText").textContent = e.text;
        modal("proof").showModal();
      });
    const progress = add(box, "section");
    add(progress, "h3", "跟进进度");
    if (!g.steps.length) add(progress, "p", "到期后将生成首期记录。");
    for (const s of g.steps) {
      const item = add(progress, "details");
      add(
        item,
        "summary",
        "第 " +
          s.ordinal +
          " 期 · " +
          (s.digest ? "已记录" : s.status === "review" ? "待核查" : "已入箱") +
          " · " +
          when(s.created),
      );
      add(item, "p", `计划 ${when(s.due)} · 已领取 ${s.claims} 次`);
      if (s.digest) {
        if (!browser) add(item, "pre", s.record);
        if (g.result === "memory" && s.event)
          button(
            item,
            "本期记忆使用记录",
            async () => {
              const current = beginProof(g.id);
              const data = await api(`/memory/uses/${s.event}`);
              if (!current()) return;
              el("proofText").textContent = JSON.stringify(data, null, 2);
              modal("proof").showModal();
            },
            "",
            false,
          );
        for (const o of g.objects ?? []) {
          if (o.period !== s.ordinal) continue;
          button(
            item,
            o.type === "capture" ? "核对标题截图" : "查看活动说明",
            async () => {
              const current = beginProof(g.id);
              const object = await api(`/goals/${g.id}/objects/${o.key}`);
              if (!current()) return;
              if (object.digest !== o.digest || object.type !== o.type) throw Error("原件不匹配");
              const bytes = Uint8Array.from(atob(object.content), (x) => x.charCodeAt(0));
              const box = el("proofText");
              if (o.type === "capture") {
                const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
                if (!current()) {
                  bitmap.close();
                  return;
                }
                const canvas = document.createElement("canvas");
                canvas.width = bitmap.width;
                canvas.height = bitmap.height;
                canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
                bitmap.close();
                box.replaceChildren(canvas);
              } else box.textContent = `不可信站点说明\n${new TextDecoder().decode(bytes)}`;
              modal("proof").showModal();
            },
            "",
            false,
          );
        }
        add(item, "small", `记录摘要 ${s.digest}`);
      } else if (!closed(g)) add(item, "p", `本期截止 ${when(s.deadline)}`);
    }
    const budget = add(box, "section");
    add(budget, "h3", "额度 · 已用 / 上限");
    for (const name of Object.keys(g.budget))
      add(budget, "p", balance(g, name)).dataset.balance = name;
    if (view === epoch) el("details").replaceChildren(box);
  }
  function balance(g: Goal, name: string) {
    const names: Record<string, string> = {
      runs: "执行次数",
      steps: "本期模型步骤",
      timeMs: "本期时间（毫秒）",
      cost: "模型费用（微元）",
      proposals: "写入提议",
      dispatch: "本期浏览器派发",
    };
    const b = g.budget[name];
    return b
      ? `${names[name]}　${b.used} / ${b.limit}　预留 ${b.reserved} · 剩余 ${b.remaining}`
      : "";
  }
  const categories = document.querySelectorAll<HTMLButtonElement>("[data-filter]");
  function matches(g: Goal, category?: string) {
    switch (category) {
      case "pending":
        return !!pending(g);
      case "active":
        return !closed(g);
      case "closed":
        return closed(g);
      case "delivered":
        return !g.restricted && g.delivery === "delivered";
      default:
        return true;
    }
  }
  async function refresh(force = false) {
    if (!token || busy) return;
    const view = epoch;
    busy = true;
    try {
      const data = await api("/goals");
      const goals: Goal[] = data.goals;
      el("login").hidden = true;
      el("logout").hidden = false;
      el("board").hidden = false;
      el("presence").textContent = presence[data.presence] ?? "";
      browser = data.browser === true;
      el("browserForm").hidden = !browser;
      el("countLabel").hidden = browser;
      el("between").hidden = browser;
      el("memory").hidden = el("recallLabel").hidden = !data.memory;
      el("mode").textContent = data.memory
        ? "记忆实例"
        : browser
          ? "合成活动实例"
          : data.private
            ? "隔离实例"
            : "只读实例";
      el("private").hidden = !data.private;
      if (proof && !goals.some((g) => g.id === proof?.goal && !g.restricted && g.integrity)) {
        clearProof();
      }
      const query = input("search").value.trim().toLowerCase();
      for (const b of categories) {
        const active = filter === b.dataset.filter;
        b.classList.toggle("chosen", active);
        b.setAttribute("aria-pressed", String(active));
        if (active) el("title").textContent = b.querySelector("strong")?.textContent ?? "";
        b.querySelector("span")?.replaceChildren(
          String(goals.filter((g) => matches(g, b.dataset.filter)).length),
        );
      }
      const items = goals.filter(
        (g) =>
          matches(g, filter) &&
          (!query || (!g.restricted && g.objective.toLowerCase().includes(query))),
      );
      el("welcome").hidden = goals.length > 0 || filter !== "all" || !!query;
      el("layout").hidden = !el("welcome").hidden;
      el("memoryPanel").hidden = !data.memory;
      const chosen = items.find((g) => g.id === selected) ?? items[0];
      selected = chosen?.id ?? "";
      const signature = JSON.stringify([
        filter,
        query,
        selected,
        goals.map((g) => [
          g.id,
          g.revision,
          g.delivery,
          g.active,
          g.integrity,
          g.restricted,
          g.steps,
        ]),
      ]);
      if (force || last !== signature) {
        const list = el("list");
        list.replaceChildren();
        el("details").hidden = !chosen;
        if (!chosen) el("details").replaceChildren();
        if (!chosen)
          add(list, "div", query ? "没有匹配的委托，试试其他关键词。" : "此分类暂无委托", "empty");
        for (const g of items) {
          const b = add(list, "button", "", g.id === selected ? "chosen" : "");
          add(b, "em", badge(g), pending(g) ? "attention" : "");
          b.setAttribute("aria-current", String(g.id === selected));
          add(b, "b", g.restricted ? "已限制访问" : g.objective);
          add(
            b,
            "small",
            g.due ? when(g.due) : g.restricted ? g.label : `第 ${g.ordinal} / ${g.count} 期`,
          );
          b.onclick = () => {
            selected = g.id;
            void refresh(true);
          };
        }
        if (chosen) await detail(chosen, view);
        last = signature;
      } else if (chosen && !chosen.restricted) {
        for (const line of document.querySelectorAll<HTMLElement>("[data-balance]"))
          line.textContent = balance(chosen, line.dataset.balance ?? "");
      }
      error();
    } catch (e) {
      if (token) el("presence").textContent = "离线 · 数据可能过期";
      error(e instanceof Error ? e.message : "连接失败");
    } finally {
      if (epoch === view) busy = false;
    }
  }
  el("access").onsubmit = (e) => {
    e.preventDefault();
    token = input("token").value.trim();
    input("token").value = "";
    void refresh(true);
  };
  el("logout").onclick = disconnect;
  for (const b of categories) {
    b.onclick = () => {
      filter = b.dataset.filter ?? "all";
      input("search").value = "";
      void refresh(true);
    };
  }
  let searchTimer: number;
  el("search").oninput = () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => void refresh(), 180);
  };
  el("compose").onsubmit = (e) => {
    e.preventDefault();
    el("new").click();
  };
  el("new").onclick = () => {
    el("validation").textContent = "";
    modal("editor").showModal();
  };
  el("draft").oninput = () => {
    input("objective").value = input("draft").value;
    creationKey = crypto.randomUUID();
  };
  el("objective").oninput = () => {
    input("draft").value = input("objective").value;
  };
  el("close").onclick = () => modal("editor").close();
  el("dismiss").onclick = clearProof;
  modal("proof").oncancel = clearProof;
  el("count").oninput = () => {
    el("multi").hidden = Number(input("count").value) <= 1;
  };
  el("register").onchange = () => {
    el("registration").hidden = el("multi").hidden = !input("register").checked;
  };
  el("save").onchange = () => {
    el("textLabel").hidden = !input("save").checked;
  };
  el("create").oninput = () => {
    creationKey = crypto.randomUUID();
  };
  el("create").onsubmit = async (e) => {
    e.preventDefault();
    const count = Number(input("count").value),
      save = input("save").checked;
    const body = browser
      ? {
          key: creationKey,
          objective: input("objective").value,
          activityId: input("activityId").value,
          maxRuns: Number(input("runs").value),
          ...(input("due").value ? { firstDueAt: new Date(input("due").value).getTime() } : {}),
          ...(input("register").checked
            ? {
                result: "browser_register",
                alias: input("alias").value,
                slot: input("slot").value,
                intervalMs: Number(input("interval").value) * 1000,
              }
            : { result: "browser_read" }),
        }
      : {
          key: creationKey,
          objective: input("objective").value,
          count,
          maxRuns: Number(input("runs").value),
          result: save ? "private_text" : input("recall").checked ? "memory" : "record",
          ...(input("due").value ? { firstDueAt: new Date(input("due").value).getTime() } : {}),
          ...(count > 1
            ? {
                intervalMs: Number(input("interval").value) * 1000,
                confirmBetween: input("confirm").checked,
              }
            : {}),
          ...(save ? { text: input("text").value } : {}),
        };
    try {
      const result = await api("/goals", body);
      // Every edit rotates the idempotency key, including edits outside the dialog.
      if (creationKey !== body.key) {
        await refresh();
        return;
      }
      selected = result.id;
      input("draft").value = "";
      creationKey = crypto.randomUUID();
      modal("editor").close();
      (el("create") as HTMLFormElement).reset();
      el("registration").hidden = true;
      el("multi").hidden = true;
      el("textLabel").hidden = true;
      (el("filters").firstElementChild as HTMLButtonElement).click();
    } catch (err) {
      if (creationKey !== body.key) return;
      el("validation").textContent = err instanceof Error ? err.message : "创建失败";
    }
  };
  window.addEventListener("pagehide", disconnect);
  setInterval(() => void refresh(), 1500);
}
