import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { cases, system } from "../datasets/p1-v1.mjs";
import { completion, estimateCny, qwen } from "../../dist/packages/runtime/src/qwen.js";

// Even a full 1M-token window at the higher regional input rate, plus 256 output tokens,
// costs under 1.10 CNY. Reserve all three slots before starting. No refunds on error.
export function reserve(root) {
  const count = cases.reduce((n, c) => n + c.turns.length, 0);
  if (count > 3 || count * 110 > 500) throw Error("budget");
  mkdirSync(root, { mode: 0o700 });
  record(root, "reservation", { count, fen: 110 * count });
}
export function record(root, name, value) {
  writeFileSync(join(root, `${name}.json`), `${JSON.stringify(value)}\n`, {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
}
export function boundedCall(root, index, turn, send) {
  const sample = cases[index];
  const step = sample.turns[turn];
  const expected = [];
  for (const prev of sample.turns.slice(0, turn)) {
    expected.push(
      { role: "user", content: prev.input },
      { role: "assistant", content: prev.expected },
    );
  }
  expected.push({ role: "user", content: step.input });
  return async (lines, signal) => {
    if (!isDeepStrictEqual(lines, expected)) throw Error("scope");
    const body = JSON.stringify({
      model: qwen.modelId,
      messages: [{ role: "system", content: system }, ...lines],
      temperature: 0,
      max_tokens: 256,
      enable_thinking: false,
      stream: false,
    });
    if (Buffer.byteLength(body) > 2048) throw Error("size");
    const slot = `${sample.id}-${turn}`;
    signal.throwIfAborted();
    record(root, `${slot}-started`, { timestamp: Date.now() });
    try {
      signal.throwIfAborted();
      const result = completion(await send(body, signal));
      const { input, output, cacheRead } = result.usage;
      record(root, `${slot}-usage`, {
        input: input + cacheRead,
        cached: cacheRead,
        output,
        cny: +estimateCny(result.usage).toFixed(7),
      });
      return result;
    } catch (e) {
      const code = /^(http_[0-9]{3}|invalid_response|invalid_usage|invalid_json|oversize)$/.test(
        e?.message,
      )
        ? e.message
        : signal.aborted
          ? "timeout"
          : "transport";
      record(root, `${slot}-error`, { code });
      throw Error(code);
    }
  };
}
