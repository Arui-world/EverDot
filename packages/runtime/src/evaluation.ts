// Deterministic metering fixture. There is deliberately no network transport.
import { randomUUID } from "node:crypto";
import { costCeiling, fits } from "../../core/src/goal.js";
import { hash } from "../../evidence/src/vault.js";
import type { Claim, Store } from "../../worker/src/inbox.js";
import { settle, type Charge } from "../../worker/src/goal-billing.js";
import { localRequest } from "./goal-model.js";

type Projection = { target: string; page: string; result: string; history: string[] };
type Grant = {
  id: string;
  version: number;
  instance: string;
  approver: string;
  expires: number;
  count: number;
  limit: number;
  rate: number;
  maxInput: number;
  maxOutput: number;
  samples: { goal: string; count: number; fields: Projection }[];
};
type Reply = { token: string; digest: string; provider: string; input: number; output: number };
const fixed = {
  endpoint: "https://meter.invalid/v1",
  method: "POST",
  model: "synthetic-1",
  template: 1,
  headers: { "content-type": "application/json" },
  currency: "micro-CNY",
  rounding: "ceil-per-1000-v1",
};
function requireFact(ok: unknown): asserts ok {
  if (!ok) throw Error("unapproved evaluation");
}
function price(g: Grant, input: number, output: number) {
  const a = costCeiling(input, g.rate, 1000),
    b = costCeiling(output, g.rate, 1000);
  requireFact(
    a !== null &&
      b !== null &&
      fits(Number.MAX_SAFE_INTEGER, a, b) &&
      input <= g.maxInput &&
      output <= g.maxOutput,
  );
  return a + b;
}
function payload(token: string, p: Projection) {
  return JSON.stringify([fixed, token, p.target, ["untrusted", p.page], p.result, p.history]);
}
function read(store: Store, version: number) {
  const row = store.db.prepare("SELECT approval FROM browser_grant WHERE version=?").get(version);
  const grant = JSON.parse(String(row?.approval));
  requireFact(
    grant.instance === store.browser?.instance &&
      grant.version === version &&
      JSON.stringify(grant.fixed) === JSON.stringify(fixed),
  );
  return grant as Grant;
}
export function authorizeFixture(store: Store, g: Grant) {
  requireFact(
    store.browser &&
      g.instance === store.browser.instance &&
      g.approver &&
      g.id &&
      [g.version, g.count, g.limit, g.expires, g.maxInput, g.maxOutput, g.rate].every(
        (n) => Number.isSafeInteger(n) && n > 0,
      ),
  );
  price(g, g.maxInput, g.maxOutput);
  store.write(() => {
    requireFact(store.authorized() && g.expires > Date.now());
    const old = store.db.prepare("SELECT * FROM browser_grant ORDER BY version DESC LIMIT 1").get();
    requireFact(
      g.version === Number(old?.version ?? 0) + 1 &&
        (!old || read(store, Number(old.version)).id === g.id),
    );
    const goals = new Set();
    for (const sample of g.samples) {
      requireFact(
        !goals.has(sample.goal) && Number.isSafeInteger(sample.count) && sample.count > 0,
      );
      goals.add(sample.goal);
      const row = store.db.prepare("SELECT spec FROM goal WHERE id=?").get(sample.goal);
      const spec = JSON.parse(String(row?.spec));
      const f = sample.fields;
      requireFact(
        spec.activityId === f.target &&
          ["garden", "museum"].includes(f.target) &&
          typeof f.page === "string" &&
          /^([A-Z]+ V[0-9]+)?$/.test(f.page) &&
          (f.result === "" || f.result === "confirmed") &&
          Array.isArray(f.history) &&
          f.history.every((x) => x === "confirmed") &&
          Object.keys(f).length === 4,
      );
    }
    store.db.prepare("UPDATE browser_grant SET stopped=1 WHERE stopped=0").run();
    store.db
      .prepare("INSERT INTO browser_grant(version,approval) VALUES(?,?)")
      .run(g.version, JSON.stringify({ ...g, fixed }));
  });
}
export function balance(store: Store, goal?: string) {
  return store.db
    .prepare(`SELECT count(*) requests,coalesce(sum(CASE WHEN r.state='settled' THEN r.cost ELSE r.maximum END),0) amount
  FROM browser_meter b JOIN goal_request r ON r.id=b.request WHERE r.state<>'void' AND (? IS NULL OR b.sample=?)`)
    .get(goal ?? null, goal ?? null) as { requests: number; amount: number };
}
function accept(store: Store, id: number, reply: Reply) {
  const db = store.db,
    row = db.prepare("SELECT * FROM browser_meter WHERE request=?").get(id);
  requireFact(
    db.isTransaction &&
      row &&
      row.token === reply.token &&
      row.digest === reply.digest &&
      typeof reply.provider === "string" &&
      reply.provider.length > 0 &&
      reply.input === row.size,
  );
  const grant = read(store, Number(row.version)),
    cost = price(grant, reply.input, reply.output);
  const usage = JSON.stringify(reply);
  if (row.provider) requireFact(row.usage === usage);
  else
    requireFact(
      db
        .prepare("UPDATE browser_meter SET provider=?,usage=? WHERE request=? AND usage IS NULL")
        .run(reply.provider, usage, id).changes === 1,
    );
  return cost;
}
export function lateUsage(store: Store, id: number, reply: Reply) {
  store.write(() => {
    const db = store.db,
      cost = accept(store, id, reply);
    const row = db.prepare("SELECT * FROM goal_request WHERE id=?").get(id) as Charge;
    if (row.state === "settled") {
      requireFact(cost === row.cost);
      return;
    }
    requireFact(["unknown", "unpriced"].includes(row.state) && cost <= row.maximum);
    db.prepare("UPDATE goal_request SET cost=? WHERE id=?").run(cost, id);
    settle(store, { ...row, cost }, "settled");
  });
}
export function meteredFixture(
  store: Store,
  job: Claim,
  writer: { check(): void; generation: number },
  version: number,
  fields: Projection,
  receive: (request: Buffer) => Reply | null,
  checkpoint?: (point: string) => void,
  serialize: (wire: Buffer) => Buffer = (wire) => wire,
) {
  const { db } = store,
    g = read(store, version);
  const sample = g.samples.find((s) => s.goal === job.goal?.id);
  requireFact(sample);
  const token = randomUUID(),
    bytes = Buffer.from(serialize(Buffer.from(payload(token, fields))));
  const digest = hash(bytes.toString("base64"));
  const maximum = price(g, g.maxInput, g.maxOutput);
  const end = performance.now() + (g.expires - Date.now());
  const active = (id: number) => {
    const used = balance(store);
    const row = db
      .prepare(`SELECT m.* FROM browser_meter m JOIN browser_grant g ON g.version=m.version
   WHERE m.request=? AND g.stopped=0 AND g.version=?`)
      .get(id, version);
    if (!row || Date.now() >= g.expires || performance.now() >= end) return false;
    const expected = read(store, version).samples.find((s) => s.goal === job.goal?.id)?.fields;
    requireFact(
      expected &&
        bytes.equals(Buffer.from(payload(token, expected))) &&
        row.token === token &&
        row.digest === digest &&
        row.size === bytes.length &&
        row.sample === sample.goal &&
        used.requests <= g.count &&
        used.amount <= g.limit &&
        balance(store, sample.goal).requests <= sample.count,
    );
    return true;
  };
  return localRequest(
    store,
    job,
    writer,
    digest,
    maximum,
    () => {
      throw Error("invalid handoff");
    },
    checkpoint,
    {
      reserve(id) {
        requireFact(
          bytes.length <= g.maxInput &&
            bytes.equals(Buffer.from(payload(token, sample.fields))) &&
            JSON.stringify(fields) === JSON.stringify(sample.fields),
        );
        db.prepare(
          "INSERT INTO browser_meter(request,version,sample,token,digest,size) VALUES(?,?,?,?,?,?)",
        ).run(id, version, sample.goal, token, digest, bytes.length);
        requireFact(active(id));
      },
      active,
      send(id) {
        const reply = receive(Buffer.from(bytes));
        return { receipt: token, cost: reply ? accept(store, id, reply) : null };
      },
    },
  );
}
