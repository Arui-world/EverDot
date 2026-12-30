export function toolMenu(names: readonly string[]) {
  if (new Set(names).size !== names.length) throw Error("ambiguous tools");
  return Object.freeze(names.length > 30 ? ["search_tools"] : [...names].sort());
}
export const evidenceSkill = Object.freeze({
  name: "evidence-check",
  version: 1,
  description: "核对两份独立观测，保留来源。",
  instructions:
    "仅比较已授权的原始观测。分别返回来源编号和原始值。缺少任一项标记缺证，数值不同标记冲突。判断不能充当原始证据。",
  tools: toolMenu(["read_observation"]),
});
export type Observation = { id: string; value: string | null };
export function compare(left: Observation, right: Observation) {
  if (left.id === right.id) throw Error("duplicate source");
  return {
    sources: [left.id, right.id],
    status:
      left.value === null || right.value === null
        ? "missing"
        : left.value === right.value
          ? "match"
          : "conflict",
  };
}
