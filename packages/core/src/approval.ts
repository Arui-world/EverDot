import { memoryPolicy, memoryTool } from "./memory.js";
import { browserPolicy } from "./browser.js";
export const browserTool = "activity";
export const toolName = "save_private_text";
export const policy = "private-text-v1";
export const logLimit = 10_000_000;
export type Action = "approve" | "deny" | "revoke";
export type Decision = {
  key: string;
  revision: number;
  digest: string;
  action: Action | "reconcile";
};
export type Source = {
  event: string;
  submission: number;
  task: number;
  assistant: number;
  call: string;
  text: string;
};
export type Intent = Omit<Source, "text"> & {
  id: string;
  effectKey: string;
  target: string;
  session: string;
  principal: string;
  dot: string;
  chat: string;
  authority: number;
  created: number;
  expires: number;
};
export function originalText(value: unknown): string {
  if (
    !value ||
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Reflect.ownKeys(value).length !== 1
  )
    throw Error("invalid_arguments");
  const text = Object.getOwnPropertyDescriptor(value, "text")?.value;
  if (
    typeof text !== "string" ||
    !text.length ||
    text.length > 65536 ||
    /[\uD800-\uDFFF]/u.test(text) ||
    text.includes("\0") ||
    bytes(text) > 65536
  )
    throw Error("invalid_arguments");
  return text;
}
export function bytes(text: string) {
  return new TextEncoder().encode(text).length;
}
export function singleCall(
  calls: readonly { id: string; name: string; arguments: unknown; argumentsError?: string }[],
  id: string,
  args: unknown,
  expectedName = toolName,
) {
  const c = calls[0];
  if (
    calls.length !== 1 ||
    !c ||
    !id ||
    id.length > 256 ||
    c.id !== id ||
    c.name !== expectedName ||
    c.argumentsError !== undefined ||
    originalText(c.arguments) !== originalText(args)
  )
    throw Error("invalid_round");
  return originalText(args);
}
export function snapshot(i: Intent, text: string, browser = false, memory = false) {
  return JSON.stringify([
    memory ? memoryPolicy : browser ? browserPolicy : policy,
    i.id,
    i.effectKey,
    i.session,
    i.event,
    String(i.submission),
    String(i.task),
    String(i.assistant),
    i.call,
    i.principal,
    i.dot,
    i.chat,
    i.authority,
    memory ? memoryTool : browser ? browserTool : toolName,
    1,
    browser ? "L2" : "L1",
    memory ? "memory" : browser ? "activity" : "private",
    i.target,
    memory ? "change" : browser ? "register" : "create",
    text,
    bytes(text),
    i.created,
    i.expires,
  ]);
}
export function deadline(created: number, received: number) {
  return Math.min(created + 600000, received + 1800000);
}
export function decide(current: string, action: Action) {
  if (current === "pending" && action === "approve") return "approved";
  if (current === "pending" && action === "deny") return "denied";
  if (current === "approved" && action === "revoke") return "revoked";
  return null;
}
export function recovery(level: string, effect: string) {
  if (level === "L0") return "read";
  if (!["L1", "L2", "L3"].includes(level)) return "block";
  if (effect === "confirmed") return "reuse";
  if (effect === "inflight" || effect === "unknown") return level === "L3" ? "freeze" : "query";
  return level === "L1" && effect === "ready" ? "check" : "block";
}
export function visibleText(text: string) {
  return JSON.stringify(text).replace(
    /[^\x21-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
