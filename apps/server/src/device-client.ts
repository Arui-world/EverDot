import type { devices } from "../../../packages/worker/src/devices.js";
import type { DeviceTask } from "../../../packages/core/src/device.js";

export function deviceClient() {
  type Row = ReturnType<ReturnType<typeof devices>["view"]>;
  const el = (id: string) => document.getElementById(id) as HTMLElement;
  const input = (id: string) => el(id) as HTMLInputElement;
  const token = input("token"),
    text = input("text");
  let secret = "",
    epoch = 0,
    ready = false;
  const state: Record<string, string> = {
    waiting_device: "等待原设备",
    waiting_approval: "待审批",
    ready: "待领取",
    running: "处理中",
    stopped: "已停止",
    completed: "已完成",
    cancelled: "已取消",
  };
  function clear() {
    epoch++;
    ready = false;
    el("tasks").replaceChildren();
    el("target").textContent = "";
    el("create").hidden = true;
    text.value = "";
    token.value = "";
  }
  function logout() {
    clear();
    secret = "";
    el("board").hidden = true;
    el("login").hidden = false;
    el("status").textContent = "未连接";
  }
  function display(row: Row) {
    const article = document.createElement("article");
    const label = document.createElement("strong");
    label.textContent = [
      row.dot,
      row.device,
      state[row.state] ?? row.state,
      row.delivered ? "已交付" : "",
      row.effect === "unknown" ? "效果未决，等待对账" : "",
      row.revoked ? "授权已失效" : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const detail = document.createElement("p");
    detail.textContent = `任务 ${row.goal} · 版本 ${row.revision}`;
    article.append(label, detail);
    function button(title: string, action: string) {
      const b = document.createElement("button");
      b.textContent = title;
      b.onclick = () =>
        submit({ goal: row.goal, revision: row.revision, digest: row.digest, action });
      article.append(b);
    }
    if (row.card) {
      const pre = document.createElement("pre");
      pre.textContent = JSON.stringify(row.card, null, 2);
      article.append(pre);
      button("批准本次写入", "approve");
      button("拒绝", "deny");
    }
    if (!row.revoked) {
      if (row.state !== "completed") button("取消委托", "cancel");
      button("撤销授权", "revoke");
    }
    return article;
  }
  async function update(data?: object) {
    clear();
    const ticket = epoch;
    el("status").textContent = "正在核对";
    const headers = { authorization: `Bearer ${secret}`, "content-type": "application/json" };
    const options = { headers, cache: "no-store", redirect: "error", credentials: "omit" } as const;
    try {
      let conflict = false;
      if (data) {
        const r = await fetch("/tasks", { ...options, method: "POST", body: JSON.stringify(data) });
        if (ticket !== epoch) return;
        conflict = !r.ok;
      }
      const response = await fetch("/tasks", options);
      if (ticket !== epoch) return;
      if (response.status === 401) {
        logout();
        el("status").textContent = "身份验证失败";
        return;
      }
      if (!response.ok) throw Error();
      const { tasks, target } = (await response.json()) as { tasks: Row[]; target: DeviceTask };
      if (ticket !== epoch) return;
      el("tasks").replaceChildren(...tasks.map(display));
      el("target").textContent = JSON.stringify(target, null, 2);
      el("create").onsubmit = (e) => {
        e.preventDefault();
        submit({ ...target, action: "write", text: text.value, expires: Date.now() + 300000 });
      };
      el("create").hidden = false;
      ready = true;
      el("status").textContent = conflict ? "操作未接受，已刷新" : "已同步";
    } catch {
      if (ticket === epoch) el("status").textContent = "连接中断，请刷新核对";
    }
  }
  function submit(body: object) {
    if (ready && navigator.onLine) void update({ ...body, key: crypto.randomUUID() });
  }
  el("login").onsubmit = (e) => {
    e.preventDefault();
    secret = token.value;
    el("board").hidden = false;
    el("login").hidden = true;
    void update();
  };
  el("refresh").onclick = () => void update();
  el("logout").onclick = logout;
  window.addEventListener("pagehide", logout);
  window.addEventListener("offline", () => {
    clear();
    el("status").textContent = "离线，操作已暂停";
  });
  window.addEventListener("online", () => {
    if (secret) void update();
  });
}
