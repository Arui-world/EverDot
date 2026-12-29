import { parseMessage } from "./message.js";
import { originalText } from "./approval.js";
import type { BrowserGoal } from "./browser.js";

export const duration = 1_800_000;
export const states = {
  ready: "进行中",
  running: "进行中",
  waiting_input: "等待",
  waiting_approval: "等待",
  waiting_device: "等待",
  paused: "已暂停",
  completed: "已完成",
  stopped: "已停止",
  cancelled: "已停止",
} as const;
export type State = keyof typeof states;
export const terminal = (state: State) => ["completed", "stopped", "cancelled"].includes(state);
export type GoalSpec = LegacyGoal | BrowserGoal;
export type LegacyGoal = {
  key: string;
  objective: string;
  count: number;
  result: "record" | "private_text";
  firstDueAt: number | null;
  intervalMs: number;
  confirmBetween: boolean;
  maxRuns: number;
  maxCostMicroCny: number;
  text: string | null;
};
export type Action = {
  key: string;
  revision: number;
  action: "pause" | "resume" | "cancel" | "confirm";
  ordinal?: number;
  todo?: string;
  digest?: string;
};

export function fits(limit: number, used: number, amount: number) {
  return (
    [limit, used, amount].every((n) => Number.isSafeInteger(n) && n >= 0) && amount <= limit - used
  );
}
// All prices in this phase are denominated in micro-CNY. Round a rational
// upper bound once, without losing precision for large integral rates.
export function costCeiling(units: number, rate: number, per: number) {
  if (![units, rate, per].every((v) => Number.isSafeInteger(v) && v >= 0) || per === 0) return null;
  const denominator = BigInt(per);
  const value = (BigInt(units) * BigInt(rate) + denominator - 1n) / denominator;
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}
export const addTime = (now: number, ms: number) =>
  fits(Number.MAX_SAFE_INTEGER, now, ms) ? now + ms : null;
export function canAct(state: State, action: Action["action"]) {
  if (terminal(state) || state === "waiting_device") return false;
  switch (action) {
    case "pause":
      return state !== "paused";
    case "resume":
      return state === "paused";
    case "cancel":
      return true;
    case "confirm":
      return state === "waiting_input";
    default:
      return false;
  }
}
export function flatJson(raw: string) {
  const value = JSON.parse(raw);
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.values(value).some((x) => typeof x === "object") ||
    Array.from(raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:/g)).length !== Object.keys(value).length
  )
    throw Error("invalid fields");
  return value;
}
export function parseGoal(raw: string, allowWrite: boolean): LegacyGoal | null {
  try {
    const data = flatJson(raw);
    const {
      key,
      objective,
      count,
      result,
      firstDueAt = null,
      intervalMs = 0,
      confirmBetween = false,
      maxRuns = 10,
      maxCostMicroCny = 0,
    } = data;
    if (
      !parseMessage({ key, text: objective }) ||
      !fits(10000, 0, maxRuns) ||
      !fits(maxRuns, 0, count) ||
      count < 1 ||
      !fits(Number.MAX_SAFE_INTEGER, 0, maxCostMicroCny) ||
      typeof confirmBetween !== "boolean" ||
      !fits(Number.MAX_SAFE_INTEGER, 0, intervalMs) ||
      (count === 1 ? Object.hasOwn(data, "intervalMs") || confirmBetween : intervalMs === 0) ||
      (firstDueAt !== null && addTime(firstDueAt, duration) === null) ||
      (result !== "record" && result !== "private_text") ||
      (result === "private_text" ? !allowWrite : Object.hasOwn(data, "text"))
    )
      return null;
    const text = result === "private_text" ? originalText({ text: data.text }) : null;
    const spec = {
      key,
      objective,
      count,
      result,
      firstDueAt,
      intervalMs,
      confirmBetween,
      maxRuns,
      maxCostMicroCny,
      text,
    };
    return Object.keys(data).every((k) => Object.hasOwn(spec, k)) ? spec : null;
  } catch {
    return null;
  }
}
export function parseAction(raw: string): Action | null {
  try {
    const { action, key, revision, ordinal, todo, digest, ...rest } = flatJson(raw);
    if (
      Object.keys(rest).length ||
      !parseMessage({ key, text: "x" }) ||
      !Number.isSafeInteger(revision) ||
      revision < 1
    )
      return null;
    if (action === "confirm") {
      if (
        !Number.isSafeInteger(ordinal) ||
        ordinal < 1 ||
        typeof todo !== "string" ||
        typeof digest !== "string" ||
        !/^[0-9a-f]{64}$/.test(digest)
      )
        return null;
      return { action, key, revision, ordinal, todo, digest };
    }
    if (
      !["pause", "resume", "cancel"].includes(action) ||
      [ordinal, todo, digest].some((v) => v !== undefined)
    )
      return null;
    return { action, key, revision };
  } catch {
    return null;
  }
}
export type Progress = {
  id: string;
  spec: GoalSpec;
  ordinal: number;
  previous: string | null;
  confirmation: string | null;
};
export function contextFor(p: Progress) {
  if (p.spec.result === "browser_read" || p.spec.result === "browser_register")
    return JSON.stringify(["browser-v1", p.id, p.spec, p.ordinal, p.previous]);
  return JSON.stringify([
    1,
    p.id,
    1,
    p.spec.objective,
    p.ordinal,
    p.spec.count,
    p.spec.result,
    p.previous,
    p.confirmation,
  ]);
}
export function privateStep(p: Progress) {
  return p.spec.result === "private_text" && p.ordinal === p.spec.count;
}
export function answerFor(p: Progress, digest: string) {
  if (p.spec.result !== "record" && p.spec.result !== "private_text")
    throw Error("browser evidence required");
  return JSON.stringify([
    1,
    p.id,
    1,
    digest,
    p.ordinal,
    p.spec.count,
    p.previous,
    p.confirmation,
    privateStep(p) ? "private_text_confirmed" : "recorded",
  ]);
}
export function summary(spec: GoalSpec) {
  if (spec.result !== "record" && spec.result !== "private_text")
    throw Error("browser evidence required");
  return (
    "已生成 " +
    spec.count +
    " 期跟进记录。" +
    (spec.result === "private_text" ? "已核验私有文本成果。" : "")
  );
}
export function budget(limit: number, used: number, reserved = 0) {
  if (!fits(limit, used, reserved)) throw Error("invalid balance");
  return { limit, used, reserved, remaining: limit - used - reserved };
}
