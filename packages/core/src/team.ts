import { flatJson } from "./json.js";
import { parseMessage } from "./message.js";

export function teamCommand(raw: string) {
  const data = flatJson(raw);
  const { key, version, action, name, role, id, dot } = data;
  const exact = (...fields: string[]) =>
    Object.keys(data).length === 3 + fields.length && fields.every((k) => Object.hasOwn(data, k));
  const uuid = (v: unknown): v is string =>
    typeof v === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
  if (
    typeof key !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(key) ||
    !Number.isSafeInteger(version) ||
    version < 0 ||
    version >= Number.MAX_SAFE_INTEGER
  )
    throw Error("invalid command");
  const base = { key: key as string, version: version as number };
  const valid = (text: unknown, max: number): text is string =>
    !!parseMessage({ key, text }) && new TextEncoder().encode(text as string).length <= max;
  switch (action) {
    case "roomPolicy":
      if (
        exact("id", "setting") &&
        uuid(id) &&
        (data.setting === "block" || data.setting === "allow")
      )
        return {
          ...base,
          action: "roomPolicy",
          id,
          setting: data.setting as "block" | "allow",
        } as const;
      if (
        exact("id", "setting", "generation", "epoch") &&
        uuid(id) &&
        uuid(data.epoch) &&
        Number.isSafeInteger(data.generation) &&
        data.generation > 0 &&
        (data.setting === "mention" || data.setting === "automatic")
      )
        return {
          ...base,
          action: "roomPolicy",
          id,
          setting: data.setting as "mention" | "automatic",
          generation: data.generation as number,
          epoch: data.epoch,
        } as const;
      break;
    case "attach":
    case "detach":
      if (exact("id", "source") && uuid(id) && uuid(data.source))
        return { ...base, action: action as "attach" | "detach", id, source: data.source } as const;
      break;
    case "inviteGuest":
    case "removeGuest": {
      const { platform, tenant, subject } = data;
      if (
        exact("id", "platform", "tenant", "subject") &&
        uuid(id) &&
        ["feishu", "telegram", "dingtalk"].includes(platform) &&
        valid(tenant, 128) &&
        valid(subject, 128)
      )
        return {
          ...base,
          action: action as "inviteGuest" | "removeGuest",
          id,
          platform: platform as string,
          tenant,
          subject,
        } as const;
      break;
    }
    case "configure":
      if (exact("id", "name", "role") && uuid(id) && valid(name, 128) && valid(role, 1024))
        return { ...base, action: "configure", id, name, role } as const;
      break;
    case "createDot":
      if (exact("name", "role") && valid(name, 128) && valid(role, 1024))
        return { ...base, action: "createDot", name, role } as const;
      break;
    case "createGroup":
      if (exact("name") && valid(name, 128))
        return { ...base, action: "createGroup", name } as const;
      break;
    case "disable":
      if (exact("id") && uuid(id)) return { ...base, action: "disable", id } as const;
      break;
    case "join":
    case "remove":
      if (exact("id", "dot") && uuid(id) && uuid(dot))
        return { ...base, action: action as "join" | "remove", id, dot } as const;
  }
  throw Error("invalid command");
}
export type TeamCommand = ReturnType<typeof teamCommand>;
