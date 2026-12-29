// Deterministic browser wire for crash tests only. No production fallback.
import { registerHooks } from "node:module";
export function synthetic() {
  const target = new URL("../../../dist/packages/computer/src/docker.js", import.meta.url).href;
  registerHooks({
    resolve(spec, context, next) {
      const resolved = next(spec, context);
      if (resolved.url === target)
        return { url: new URL("./wire.mjs", import.meta.url).href, shortCircuit: true };
      return resolved;
    },
  });
}
