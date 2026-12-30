import { measure } from "../../core/src/memory.js";
export type RecordPart = {
  id: string;
  room: string;
  generation: number;
  actor: string;
  kind: "observation" | "judgment" | "excerpt";
  text: string;
  sources: string[];
};

// Only owner-published observations and excerpts can cross actors. Derived data is
// visible only when every dependency is visible to the unchanged audience.
export function project(parts: RecordPart[], room: string, generation: number, actor: string) {
  const visible = new Map<string, RecordPart>();
  for (const part of parts) {
    if (part.room !== room || part.generation !== generation || !part.text || visible.has(part.id))
      continue;
    if (
      part.kind === "judgment" &&
      (part.actor !== actor || !part.sources.length || !part.sources.every((id) => visible.has(id)))
    )
      continue;
    if (
      part.kind !== "judgment" &&
      (part.sources.length || !(part.kind === "observation" || part.kind === "excerpt"))
    )
      continue;
    visible.set(part.id, part);
  }
  return [...visible.values()];
}
export function bounded(history: RecordPart[]) {
  const items: { id: string; text: string; kind: string }[] = [];
  let total = 2;
  for (let i = history.length - 1; i >= 0 && items.length < 200; i--) {
    const part = history[i];
    if (!part) break;
    const { id, text, kind } = part;
    const item = { id, text, kind };
    total += measure(JSON.stringify(item)).bytes + Number(!!items.length);
    if (total > 25000) break;
    items.push(item);
  }
  return items.reverse();
}
