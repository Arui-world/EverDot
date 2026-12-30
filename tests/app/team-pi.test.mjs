import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fixture } from "./fixture.mjs";
import { localTurn } from "../../dist/packages/runtime/src/collaboration.js";
import { project, bounded } from "../../dist/packages/memory/src/audience.js";
test("AC01.3 V1 Pi receives only current actor and audience projection", async (t) => {
  const { config } = fixture(t);
  const rows = [];
  let generation = 1;
  const add = (id, actor, text, sources = [], kind = sources.length ? "judgment" : "observation") =>
    rows.push({ id, room: "room", actor, generation, kind, text, sources });
  add("root", "a", "shared private-old");
  add("other", "b", "shared second");
  add("summary", "a", "only-A", ["root", "other"]);
  async function turn(actor, barrier = () => {}) {
    const id = randomUUID(),
      epoch = generation;
    const input = JSON.stringify(bounded(project(rows, "room", epoch, actor)));
    let actual;
    const answer = await localTurn(join(config.dir, `${id}.sqlite`), id, input, (received) => {
      actual = received;
      barrier();
      return received;
    });
    if (epoch !== generation) return null;
    assert.equal(actual, answer.text);
    return actual;
  }
  assert.match(await turn("a"), /only-A/);
  assert.doesNotMatch(await turn("b"), /only-A/);
  assert.equal(await turn("a", () => generation++), null);
  add("derived", "a", "leak", ["summary", "root"]);
  add("fresh", "b", "new");
  assert.doesNotMatch(await turn("a"), /private-old|only-A|leak|second/);
  generation++;
  add("grant", "b", "shared", [], "excerpt");
  const rebuilt = await turn("a");
  assert.match(rebuilt, /shared/);
  assert.doesNotMatch(rebuilt, /private-old|only-A|leak|second|new/);
});
