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
