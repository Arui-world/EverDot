import { plan, type BrowserGoal, type BrowserStep } from "../../core/src/browser.js";
import { hash } from "../../evidence/src/vault.js";
import { origin, type Conditions } from "./station.js";
import { render } from "./template.js";

export function operations(spec: BrowserGoal, period: number, event: string) {
  const actions = plan(spec, period);
  return actions.slice(0, 7).map((step, index) => ({
    id: `activity-${event}-${index + 1}`,
    text: JSON.stringify(
      step === "alias" && spec.result === "browser_register"
        ? ["register", spec.activityId, spec.alias, spec.slot]
        : [step, spec.activityId],
    ),
  }));
}
export function modelInput(spec: BrowserGoal, c: Conditions, index: number, period: number) {
  return JSON.stringify([
    "activity-v1",
    period,
    spec.activityId,
    spec.result,
    index >= 4
      ? [
          "untrusted",
          render(c).title,
          c.notice && c.notice.area !== "hidden" ? c.notice.text : null,
        ]
      : null,
    period === 2 && spec.result === "browser_register" ? [spec.alias, spec.slot] : null,
    Array.from({ length: index }, (_, i) => [i + 1, "confirmed"]),
  ]);
}
export function pageBefore(c: Conditions, index: number) {
  const page = render(c);
  return hash(index === 0 ? "about:blank" : index < 3 ? page.list : page.detail);
}
export function urlAfter(c: Conditions, step: BrowserStep) {
  return (
    origin +
    (step === "submit"
      ? `/join/${c.activity}`
      : `/${c.activity}/${step === "list" || step === "read-list" ? "list" : "detail"}`)
  );
}
export function parameters(spec: BrowserGoal, event: string, period: number, index: number) {
  return hash(
    JSON.stringify([
      operations(spec, period, event)[Math.min(index, 6)],
      plan(spec, period)[index],
    ]),
  );
}
