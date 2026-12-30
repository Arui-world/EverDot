import { flatJson } from "./json.js";
import { parseMessage } from "./message.js";
export function command(raw: string) {
  const data: Record<string, unknown> = flatJson(raw);
  const { key, action, actor, room, text, goal, version, cap, source, digest, tool } = data;
  const uuid = (v: unknown): v is string =>
    typeof v === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
  const amount = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(key) || !amount(version))
    throw Error();
  const exact = (...keys: string[]) =>
    Object.keys(data).length === keys.length + 3 && keys.every((k) => Object.hasOwn(data, k));
  const base = { version, key };
  if (
    action === "send" &&
    (exact("room", "actor", "text", "cap") ||
      (exact("room", "actor", "text", "cap", "limits") && typeof data.limits === "string")) &&
    uuid(actor) &&
    uuid(room) &&
    typeof text === "string" &&
    parseMessage({ key, text }) &&
    amount(cap) &&
    cap <= 10000
  ) {
    const limits: Record<string, number> =
      data.limits === undefined ? {} : flatJson(data.limits as string);
    if (!Object.entries(limits).every(([id, n]) => uuid(id) && amount(n) && n <= cap))
      throw Error("invalid limits");
    return { ...base, action, actor, room, text, cap, limits } as const;
  }
  if (!uuid(goal)) throw Error();
  const target = { ...base, goal };
  switch (action) {
    case "publish":
      if (
        exact("goal", "source", "text") &&
        uuid(source) &&
        typeof text === "string" &&
        parseMessage({ key, text })
      )
        return { ...target, action, source, text } as const;
      break;
    case "assign":
    case "take":
      if (
        exact("goal", "actor", "text") &&
        uuid(actor) &&
        typeof text === "string" &&
        parseMessage({ key, text })
      )
        return { ...target, action, actor, text } as const;
      break;
    case "accept":
    case "pause":
    case "resume":
    case "cancel":
      if (exact("goal")) return { ...target, action } as const;
      break;
    case "approve":
    case "reject":
      if (exact("goal", "digest") && typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest))
        return { ...target, action, digest } as const;
      break;
    case "propose":
      if (
        exact("goal", "text", "tool") &&
        (tool === "inspect" || tool === "record" || tool === "reply") &&
        typeof text === "string" &&
        parseMessage({ key, text })
      )
        return { ...target, action, text, tool: tool as "inspect" | "record" | "reply" } as const;
  }
  throw Error("invalid command");
}
export type Command = ReturnType<typeof command>;
