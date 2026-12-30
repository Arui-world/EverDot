import { created, type VerifiedMessage } from "./im.js";

// The connection has to authenticate the tenant and bot and attest the audience.
// These fields never come from user-provided text or a public JSON endpoint.
type Proof = {
  platform: "telegram" | "feishu" | "dingtalk";
  tenant: string;
  bot: string;
  audience: string;
  uncertainty: number;
  event: string;
  mentionIds: string[];
  thread: string;
};
function token(x: unknown) {
  if (typeof x !== "string" || !x || x.length > 512 || x.trim() !== x) throw Error();
  return x;
}
function numberId(x: unknown) {
  if (!Number.isSafeInteger(x) || !x) throw Error();
  return String(x);
}
function object(x: unknown): Record<string, unknown> {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw Error();
  return x as Record<string, unknown>;
}
export function normalize(proof: Proof, payload: unknown): VerifiedMessage | null {
  try {
    const { tenant, bot, platform, uncertainty, event, thread, audience, mentionIds } = proof;
    const common = {
      tenant: token(tenant),
      bot: token(bot),
      platform,
      event: token(event),
      thread,
      audience: token(audience),
      mentions: mentionIds.map(token),
    };
    const item = object(payload);
    switch (platform) {
      case "telegram": {
        const m = object(item.message),
          chat = object(m.chat),
          from = object(m.from);
        if (
          numberId(item.update_id) !== event ||
          from.is_bot !== false ||
          m.sender_chat ||
          m.edit_date ||
          item.edited_message ||
          typeof m.text !== "string" ||
          typeof m.date !== "number" ||
          !["private", "group", "supergroup"].includes(String(chat.type))
        )
          return null;
        if ((m.message_thread_id === undefined ? "" : numberId(m.message_thread_id)) !== thread)
          return null;
        return {
          ...common,
          kind: chat.type === "private" ? "private" : "group",
          message: numberId(m.message_id),
          chat: numberId(chat.id),
          sender: numberId(from.id),
          text: m.text,
          time: created(platform, m.date, uncertainty),
        };
      }
      case "feishu": {
        const header = object(item.header),
          body = object(item.event),
          m = object(body.message),
          sender = object(body.sender);
        if (
          header.event_type !== "im.message.receive_v1" ||
          header.event_id !== event ||
          header.tenant_key !== tenant ||
          sender.sender_type !== "user" ||
          m.message_type !== "text" ||
          (m.chat_type !== "p2p" && m.chat_type !== "group") ||
          (m.thread_id ?? "") !== thread ||
          !/^\d+$/.test(token(m.create_time))
        )
          return null;
        const content = object(JSON.parse(tokenContent(m.content)));
        return {
          ...common,
          kind: m.chat_type === "p2p" ? "private" : "group",
          message: token(m.message_id),
          chat: token(m.chat_id),
          sender: token(object(sender.sender_id).open_id),
          text: tokenContent(content.text),
          time: created(platform, Number(m.create_time), uncertainty),
        };
      }
      case "dingtalk": {
        if (
          item.msgtype !== "text" ||
          item.senderCorpId !== tenant ||
          item.robotCode !== bot ||
          typeof item.createAt !== "number" ||
          (item.conversationType !== "1" && item.conversationType !== "2") ||
          thread !== ""
        )
          return null;
        return {
          ...common,
          kind: item.conversationType === "1" ? "private" : "group",
          message: token(item.msgId),
          chat: token(item.conversationId),
          sender: token(item.senderStaffId),
          text: tokenContent(object(item.text).content),
          time: created(platform, item.createAt, uncertainty),
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}
function tokenContent(x: unknown) {
  if (typeof x !== "string" || !x.trim() || x.length > 65536) throw Error();
  return x;
}
