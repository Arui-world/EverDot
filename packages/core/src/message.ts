export type Message = Readonly<{ key: string; text: string }>;

function valid(s: unknown, limit: number): s is string {
  return (
    typeof s === "string" &&
    s.length <= limit &&
    s.trim().length > 0 &&
    !s.includes("\0") &&
    !/[\uD800-\uDFFF]/u.test(s) &&
    new TextEncoder().encode(s).byteLength <= limit
  );
}

export function parseMessage(body: unknown): Message | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const data = body as Record<string, unknown>;
  if (!Object.hasOwn(data, "key") || !Object.hasOwn(data, "text") || Object.keys(data).length !== 2)
    return null;
  if (!valid(data.key, 128) || !valid(data.text, 16384)) return null;
  return { key: data.key, text: data.text };
}

// Compare only inside the authenticated binding and key, before any SDK call.
export function admission(existing: string | undefined, text: string) {
  if (existing === undefined) return "new";
  return existing === text ? "duplicate" : "conflict";
}
