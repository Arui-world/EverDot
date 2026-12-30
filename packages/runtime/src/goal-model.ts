import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { contextFor, answerFor, costCeiling, fits, privateStep } from "../../core/src/goal.js";
import { toolName } from "../../core/src/approval.js";
import { hash } from "../../evidence/src/vault.js";
import type { Claim, Store } from "../../worker/src/inbox.js";
import { live, observe, sameGrant, stopGoal } from "../../worker/src/goals.js";
import type { Execution } from "./model.js";

import { settle, type Charge } from "../../worker/src/goal-billing.js";
type LocalResult = { receipt: string; cost: number | null };
// Synchronous local adapter only. No async transport or retry between the
// authorization check and admission. The price argument is for metered fixtures.
export function localRequest(
  store: Store,
  job: Claim,
  writer: { check(): void; generation: number },
  digest: string,
  maximum: number,
  receive: () => LocalResult | null,
  checkpoint?: Execution["checkpoint"],
  batch?: { reserve(id: number): void; active(id: number): boolean; send(id: number): LocalResult },
  stillCurrent?: () => boolean,
) {
  const { db, write } = store,
    p = job.goal;
  if (!p || contextFor(p) !== job.input) throw Error("wrong input");
  function eligible() {
    writer.check();
    const now = Date.now();
    if (!live(db, job, now)) return false;
    observe(db, now);
    return true;
  }
  const generation = p.generation;
  const goalId = p.id;
  const prior = db
    .prepare("SELECT receipt FROM goal_request WHERE event=? AND digest=? AND state='settled'")
    .get(job.id, digest);
  if (prior) {
    if (!write(eligible)) throw Error("stopped");
    return String(prior.receipt);
  }
  const id = write(() => {
    if (!eligible()) return null;
    if (
      db.prepare("SELECT 1 FROM goal_request WHERE state NOT IN ('settled','void') LIMIT 1").get()
    )
      throw Error("unresolved model request");
    const used = Number(
      db.prepare("SELECT count(*) n FROM goal_request WHERE event=? AND state<>'void'").get(job.id)
        ?.n,
    );
    if (!fits(store.browser ? 12 : 2, used, 1)) {
      stopGoal(db, p.id, "steps", Date.now());
      return null;
    }
    if (
      !fits(p.spec.maxCostMicroCny, 0, maximum) ||
      db
        .prepare("UPDATE goal SET reserved=reserved+? WHERE id=? AND used+reserved<=?")
        .run(maximum, p.id, p.spec.maxCostMicroCny - maximum).changes !== 1
    ) {
      stopGoal(db, p.id, "cost", Date.now());
      return null;
    }
    const request = Number(
      db
        .prepare(
          "INSERT INTO attempt(event,run,started,state,reason) VALUES(?,?,?,'started','goal')",
        )
        .run(job.id, job.run, Date.now()).lastInsertRowid,
    );
    db.prepare(
      "INSERT INTO goal_request(id,event,generation,writer,digest,state,maximum) VALUES(?,?,?,?,?,'reserved',?)",
    ).run(request, job.id, p.generation, writer.generation, digest, maximum);
    batch?.reserve(request);
    return request;
  });
  if (id === null) throw Error("stopped");
  const read = () => db.prepare("SELECT * FROM goal_request WHERE id=?").get(id) as Charge;
  function transition(from: string, to: string) {
    if (
      db
        .prepare(
          "UPDATE goal_request SET state=? WHERE id=? AND event=? AND state=? AND generation=? AND writer=? AND digest=? AND maximum=?",
        )
        .run(to, id, job.id, from, generation, writer.generation, digest, maximum).changes !== 1
    )
      throw Error("lost attempt");
    if (
      !db
        .prepare(`SELECT 1 FROM goal g JOIN goal_step s ON s.goal=g.id JOIN goal_request r ON r.event=s.event
      JOIN attempt a ON r.id=a.id WHERE r.id=? AND a.run=? AND a.event=? AND a.state='started'
      AND g.reserved=r.maximum AND g.used+g.reserved<=json_extract(g.spec,'$.maxCostMicroCny')`)
        .get(id, job.run, job.id)
    )
      throw Error("reservation mismatch");
    // This stack still owns the single-use handoff. A withdrawn grant invalidates
    // writer.check(), but cannot make a call that we have not entered ambiguous.
    if (sameGrant(db, job.id) && eligible()) {
      if (stillCurrent && !stillCurrent()) stopGoal(db, goalId, "memory_changed", Date.now());
      else if (!batch || batch.active(Number(id))) return true;
    }
    settle(store, read(), "void");
    return false;
  }
  checkpoint?.("reserved");
  if (!write(() => transition("reserved", "armed"))) throw Error("stopped");
  checkpoint?.("armed");
  const response = write(() => {
    if (!transition("armed", "admitted")) return null;
    if (batch) return batch.send(id);
    const result = receive();
    // Only the synchronous memory adapter can prove expiry before handoff.
    if (result === null) {
      settle(store, read(), "void");
      stopGoal(db, p.id, "memory_changed", Date.now());
    }
    return result;
  });
  if (!response) throw Error("stopped");
  checkpoint?.("received");
  const cost = response.cost;
  const trusted = cost !== null && fits(maximum, 0, cost);
  write(() => {
    writer.check();
    if (
      db
        .prepare("UPDATE goal_request SET state=?,receipt=?,cost=? WHERE id=? AND state='admitted'")
        .run(trusted ? "returned" : "unpriced", response.receipt, trusted ? cost : null, id)
        .changes !== 1
    )
      throw Error("invalid charge");
  });
  checkpoint?.("priced");
  if (!trusted) throw Error("unknown cost");
  write(() => {
    writer.check();
    settle(store, read(), "settled");
  });
  return response.receipt;
}

export function goalModel(
  store: Store,
  job: Claim,
  writer: { check(): void; generation: number },
  options: Execution,
  seal: () => void,
): FauxResponseFactory {
  return ({ messages }) => {
    try {
      const p = job.goal;
      const users = messages.filter((m) => m.role === "user");
      const value = users[0]?.content;
      const input =
        typeof value === "string"
          ? value
          : value?.length === 1 && value[0]?.type === "text"
            ? value[0].text
            : null;
      if (!p || users.length !== 1 || input !== job.input || input !== contextFor(p))
        throw Error("wrong goal");
      const card = store.approvals?.byEvent(job.id);
      const proposing = privateStep(p) && !card;
      if (card) {
        if (
          card.status !== "confirmed" ||
          !privateStep(p) ||
          store.approvals?.verify(card).text !== p.spec.text
        )
          throw Error("unconfirmed");
      }
      if (proposing && messages.at(-1)?.role !== "user") throw Error("wrong proposal");
      if (p.spec.result === "memory") {
        const mem = store.memory;
        if (!mem || card || messages.at(-1)?.role !== "user") throw Error("memory disabled");
        const prior = mem.use(job.id);
        const selection = prior
          ? undefined
          : store.write(() => mem.prepare(p.spec.objective, p.deadline))();
        const request = selection
          ? hash(JSON.stringify([input, selection.plan]))
          : mem.checked(job.id, input);
        const expected = answerFor(p, request);
        const response = localRequest(
          store,
          job,
          writer,
          hash(JSON.stringify([input, expected])),
          0,
          () => {
            if (!selection) throw Error("missing selection");
            const admitted = mem.receive(job.id, input, selection, options.memoryInput);
            if (admitted === null) return null;
            if (admitted !== request) throw Error("invalid memory handoff");
            return { receipt: expected, cost: 0 };
          },
          options.checkpoint,
          undefined,
          selection ? () => mem.active(selection) : undefined,
        );
        if (response !== expected || mem.checked(job.id, input) !== request)
          throw Error("wrong memory result");
        return fauxAssistantMessage(response);
      }
      const expected = proposing ? "proposal" : answerFor(p, hash(input));
      // Local is a fixed price per request, independent of content length.
      const ceiling = costCeiling(1, 0, 1);
      if (ceiling === null) throw Error("missing price");
      const receipt = localRequest(
        store,
        job,
        writer,
        hash(JSON.stringify([input, expected])),
        ceiling,
        () => {
          options.goalInputDigests?.push(hash(input));
          return { receipt: expected, cost: 0 };
        },
        options.checkpoint,
      );
      if (receipt !== expected) throw Error("answer mismatch");
      return proposing
        ? fauxAssistantMessage(
            fauxToolCall(toolName, { text: p.spec.text }, { id: `save-${job.id}` }),
            { stopReason: "toolUse" },
          )
        : fauxAssistantMessage(receipt);
    } catch {
      seal();
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "blocked" });
    }
  };
}
