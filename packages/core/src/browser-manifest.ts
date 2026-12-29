import { plan, type BrowserGoal, type BrowserStep } from "./browser.js";

export type Digest = (text: string) => string;
export type Original = {
  instance: string;
  authority: number;
  dot: string;
  goal: string;
  version: number;
  period: number;
  event: string;
  session: string;
  submission: number;
  task: number;
  call: string;
  ordinal: number;
};
export type ObjectProof = Original & {
  attempt: string;
  page: string;
  conditions: string;
  key: string;
  type: "download" | "capture";
  length: number;
  digest: string;
};
export const objectLimit = Object.freeze({ download: 65536, capture: 2097152 });
function required(value: unknown): asserts value {
  if (!value) throw Error("invalid browser evidence");
}
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const identifier = (s: string) => typeof s === "string" && /^[a-zA-Z0-9._:-]{1,160}$/.test(s);
const digest = (s: string) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
export function originTuple(o: Original) {
  required(
    [o.instance, o.dot, o.goal, o.event, o.session, o.call].every(identifier) &&
      [o.authority, o.period, o.submission, o.task, o.ordinal].every(positive) &&
      o.version === 1 &&
      o.period <= 2 &&
      o.ordinal <= 9,
  );
  return [
    o.instance,
    o.authority,
    o.dot,
    o.goal,
    o.version,
    o.period,
    o.event,
    o.session,
    o.submission,
    o.task,
    o.call,
    o.ordinal,
  ];
}
export function objectTuple(o: ObjectProof) {
  required(
    identifier(o.attempt) &&
      digest(o.page) &&
      digest(o.conditions) &&
      identifier(o.key) &&
      Object.hasOwn(objectLimit, o.type) &&
      positive(o.length) &&
      o.length <= objectLimit[o.type] &&
      digest(o.digest),
  );
  return [originTuple(o), o.attempt, o.page, o.conditions, o.key, o.type, o.length, o.digest];
}

export type ActionRecord = Original & {
  name: BrowserStep;
  attempts: { id: string; seq: number; proof: string; status: "selected" | "discarded" }[];
  parameters: string;
  before: string;
  after: string;
  receipt: string;
  outlet: string | null;
  object: ObjectProof | null;
};
export type Period = {
  event: string;
  session: string;
  file: string;
  submission: number;
  task: number;
  input: string;
  answerId: number;
  answer: string;
  previous: string | null;
  actions: ActionRecord[];
  conditions: string;
  approval: string | null;
  terminal: string | null;
};
type Definition = {
  instance: string;
  authority: number;
  dot: string;
  goal: string;
  spec: BrowserGoal;
};
// Accept only facts independently read from originals. No stored manifest or Outbox text is an input.
export function browserManifest(
  def: Definition,
  periods: Period[],
  hash: Digest,
  reference: string | null,
) {
  const { instance, authority, dot, goal, spec } = def;
  required(periods.length > 0 && periods.length <= spec.count);
  const events = new Set<string>(),
    files = new Set<string>(),
    keys = new Set<string>(),
    attempts = new Set<string>();
  let previous: string | null = null,
    conditions: string | undefined,
    description: string | undefined;
  const entries = periods.map((p, i) => {
    const period = i + 1,
      steps = plan(spec, period),
      write = period === 2;
    required(
      p.previous === previous &&
        p.actions.length === steps.length &&
        identifier(p.event) &&
        !events.has(p.event) &&
        p.file &&
        !files.has(p.file) &&
        positive(p.task) &&
        positive(p.answerId) &&
        [p.input, p.answer, p.conditions].every(digest) &&
        (conditions === undefined || conditions === p.conditions),
    );
    required(
      write
        ? p.approval && p.terminal && digest(p.approval) && digest(p.terminal)
        : p.approval === null && p.terminal === null,
    );
    conditions = p.conditions;
    events.add(p.event);
    files.add(p.file);
    const numbers: number[] = [];
    let selected = 0;
    const actions = p.actions.map((a, j) => {
      const origin = originTuple(a);
      required(
        a.name === steps[j] &&
          a.ordinal === j + 1 &&
          a.period === period &&
          a.instance === instance &&
          a.authority === authority &&
          a.dot === dot &&
          a.goal === goal &&
          a.event === p.event &&
          a.session === p.session &&
          a.submission === p.submission,
      );
      required([a.parameters, a.before, a.after, a.receipt].every(digest));
      const network = ["list", "detail", "download", "submit"].includes(a.name);
      required(network ? a.outlet && digest(a.outlet) : a.outlet === null);
      let last = 0;
      const proofs = a.attempts.map(({ id, seq, proof, status }) => {
        required(
          identifier(id) &&
            !attempts.has(id) &&
            positive(seq) &&
            seq > last &&
            seq <= 24 &&
            digest(proof) &&
            (status === "selected" || status === "discarded"),
        );
        last = seq;
        attempts.add(id);
        numbers.push(seq);
        return [id, seq, proof];
      });
      const successes = a.attempts.filter((t) => t.status === "selected");
      required(successes.length === 1);
      const chosen = successes[0];
      required(chosen && chosen.seq > selected);
      selected = chosen.seq;
      const o = a.object;
      if (a.name === "download" || a.name === "capture") {
        required(
          o &&
            o.type === a.name &&
            !keys.has(o.key) &&
            o.page === a.before &&
            o.conditions === p.conditions &&
            o.attempt === chosen.id &&
            JSON.stringify(originTuple(o)) === JSON.stringify(origin),
        );
        if (a.name === "download") {
          required(description === undefined || description === o.digest);
          description = o.digest;
        }
        keys.add(o.key);
      } else required(o === null);
      return [
        origin,
        a.name,
        proofs,
        chosen.seq,
        a.parameters,
        a.before,
        a.after,
        a.receipt,
        a.outlet,
        o ? objectTuple(o) : null,
      ];
    });
    required(numbers.sort((a, b) => a - b).every((seq, index) => seq === index + 1));
    const entry = [
      period,
      p.event,
      p.file,
      p.submission,
      p.task,
      p.input,
      p.answerId,
      p.answer,
      p.previous,
      actions,
      p.conditions,
      p.approval,
      p.terminal,
    ];
    previous = hash(JSON.stringify(entry));
    return entry;
  });
  const manifest = JSON.stringify([
    1,
    instance,
    authority,
    dot,
    goal,
    1,
    hash(JSON.stringify(spec)),
    entries,
  ]);
  const complete = periods.length === spec.count;
  const enrolled = complete && spec.result === "browser_register";
  required(enrolled ? reference && identifier(reference) : reference === null);
  const body = complete
    ? "活动 " +
      spec.activityId +
      (enrolled ? ` 报名成功。回执 ${reference}。` : " 查询完成。") +
      "证据 " +
      hash(manifest) +
      "。"
    : null;
  return { manifest, previous, body };
}
