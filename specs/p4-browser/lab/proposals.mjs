import { fauxToolCall as original } from "@earendil-works/pi-ai/providers/faux";
export { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
let force;
export function override(text) {
  force = text;
}
export function fauxToolCall(name, args, options) {
  const forbidden = force && options.id.endsWith("-5");
  return original(name, forbidden ? { text: force } : args, options);
}
