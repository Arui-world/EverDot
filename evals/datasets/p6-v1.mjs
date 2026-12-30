// Frozen synthetic oracle. The runner never passes the expected verdict to Pi.
export const cases = Object.freeze([
  { id: "agree", values: ["alpha", "alpha"], expected: "match" },
  { id: "differ", values: ["alpha", "beta"], expected: "conflict" },
  { id: "absent", values: ["alpha", null], expected: "missing" },
]);
export const repetitions = 3;
export const policy = Object.freeze({
  tools: ["read_observation"],
  maxSteps: 3,
  maxCost: 0,
  concurrency: 1,
  sources: ["source-1", "source-2"],
  model: "faux-1",
  prompt: "evidence-check-v1",
});
