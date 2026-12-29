import { flatJson, fits, parseGoal, type LegacyGoal } from "./goal.js";

export const browserPolicy = "browser-activity-v1";
export const browserSite = "activity-lab-v1";
const catalog = ["garden", "museum"] as const;
export type BrowserGoal = Omit<LegacyGoal, "result" | "text" | "count" | "confirmBetween"> & {
  activityId: (typeof catalog)[number];
  confirmBetween: false;
  text: null;
} & (
    | { result: "browser_read"; count: 1 }
    | { result: "browser_register"; count: 2; alias: "guest" | "visitor"; slot: "am" | "pm" }
  );

// The public shape has neither count nor any driver, endpoint, or identity fields.
export function parseBrowserGoal(raw: string): BrowserGoal | null {
  try {
    const { result, activityId, alias, slot, ...other } = flatJson(raw);
    const write = result === "browser_register";
    if (
      (!write && result !== "browser_read") ||
      !catalog.includes(activityId) ||
      Object.keys(other).some(
        (k) =>
          !["key", "objective", "firstDueAt", "maxRuns", "maxCostMicroCny", "intervalMs"].includes(
            k,
          ),
      )
    )
      return null;
    if (
      write
        ? !["guest", "visitor"].includes(alias) || !["am", "pm"].includes(slot)
        : alias !== undefined || slot !== undefined
    )
      return null;
    const common = parseGoal(
      JSON.stringify({ ...other, count: write ? 2 : 1, result: "record" }),
      false,
    );
    if (!common) return null;
    const base = { ...common, activityId, confirmBetween: false as const, text: null };
    return write
      ? { ...base, result: "browser_register", count: 2, alias, slot }
      : { ...base, result: "browser_read", count: 1 };
  } catch {
    return null;
  }
}
export function canonicalBrowserGoal(value: BrowserGoal) {
  const {
    count: _count,
    text: _text,
    confirmBetween: _confirm,
    firstDueAt,
    intervalMs,
    ...input
  } = value;
  const parsed = parseBrowserGoal(
    JSON.stringify({
      ...input,
      ...(firstDueAt === null ? {} : { firstDueAt }),
      ...(value.result === "browser_register" ? { intervalMs } : {}),
    }),
  );
  return !!parsed && JSON.stringify(parsed) === JSON.stringify(value);
}

const readSteps = ["list", "read-list", "detail", "read-detail", "download", "capture"] as const;
const writeSteps = [...readSteps, "alias", "slot", "submit"] as const;
export type BrowserStep = (typeof writeSteps)[number];
export function plan(goal: BrowserGoal, ordinal: number): readonly BrowserStep[] {
  if (
    !canonicalBrowserGoal(goal) ||
    !Number.isInteger(ordinal) ||
    ordinal < 1 ||
    ordinal > goal.count
  )
    throw Error("invalid browser period");
  return Object.freeze(ordinal === 2 ? writeSteps : readSteps);
}
export const limits = Object.freeze({ model: 12, dispatch: 24, bytes: 8 * 1024 * 1024 });
export function allowance(kind: keyof typeof limits, used: number, amount: number) {
  return amount > 0 && fits(limits[kind], used, amount);
}

// Receipt conclusions must be established by the independent station lookup.
// A lost claim acknowledgement is never evidence that the right is still unused.
export function recovery(facts: {
  claim: "ready" | "ambiguous" | "claimed";
  isolated: boolean;
  disposed: boolean;
  active: boolean;
  receipt: "missing" | "conflict" | "confirmed" | "not_applied";
}) {
  if (!facts.isolated) return "freeze";
  if (facts.claim === "claimed") {
    if (facts.receipt === "confirmed" || facts.receipt === "not_applied") return facts.receipt;
    return "lookup";
  }
  return facts.claim === "ready" && facts.active && facts.disposed && facts.receipt === "missing"
    ? "resume"
    : "freeze";
}
