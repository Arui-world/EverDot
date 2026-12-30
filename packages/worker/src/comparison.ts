import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { compare, evidenceSkill, type Observation } from "../../core/src/skills.js";
import { localTurn } from "../../runtime/src/collaboration.js";

// §6.4 evaluation only. The parent grants a single source to each reader.
// No writer, delivery handle, nested delegation or independent allowance is passed.
export async function evaluatePair(
  dir: string,
  sources: [Observation, Observation],
  children: boolean,
  active: () => boolean,
) {
  const root = randomUUID(),
    session = randomUUID(),
    results: Observation[] = [];
  const trace: {
    assignment: string;
    session: string;
    parent: string | null;
    source: string;
    tool: string;
    bytes: number;
    task: number;
  }[] = [];
  let steps = 0;
  for (const item of sources) {
    const id = randomUUID(),
      assignment = children ? randomUUID() : root;
    const scope = children ? randomUUID() : session;
    const input = JSON.stringify({ skill: evidenceSkill, source: item });
    let bytes = 0;
    if (!active()) throw Error("inactive parent");
    const answer = await localTurn(
      join(dir, `${scope}.sqlite`),
      id,
      input,
      (actual, historyBytes) => {
        bytes = Buffer.byteLength(actual) + historyBytes;
        if (!active() || ++steps > 3 || actual !== input) throw Error("quota");
        const { source } = JSON.parse(actual);
        if (source.id !== item.id || source.value !== item.value) throw Error("wrong evidence");
        return JSON.stringify(source);
      },
      children ? 0 : results.length,
    );
    if (!active() || answer.text !== JSON.stringify(item)) throw Error("invalid observation");
    results.push(JSON.parse(answer.text));
    trace.push({
      assignment,
      session: scope,
      parent: children ? root : null,
      source: item.id,
      tool: "read_observation",
      bytes,
      task: Number(answer.task),
    });
  }
  const id = randomUUID(),
    input = JSON.stringify(results);
  if (!active()) throw Error("parent cancelled");
  let finalBytes = 0;
  const final = await localTurn(
    join(dir, `${session}.sqlite`),
    id,
    input,
    (actual, historyBytes) => {
      finalBytes = Buffer.byteLength(actual) + historyBytes;
      if (!active() || ++steps > 3 || actual !== input) throw Error("quota");
      const [left, right] = JSON.parse(actual);
      return JSON.stringify(compare(left, right));
    },
    children ? 0 : 2,
  );
  if (!active()) throw Error("parent cancelled");
  return {
    verdict: JSON.parse(final.text),
    trace,
    steps,
    bytes: trace.reduce((n, t) => n + t.bytes, finalBytes),
    cost: 0,
  };
}
