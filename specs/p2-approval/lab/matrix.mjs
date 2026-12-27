import test from "node:test";
import assert from "node:assert/strict";
import { meter, piChallenge } from "../../../tests/app/p2-boundaries.mjs";
import { proposal } from "../../../tests/app/private.mjs";
import { killAt } from "../../../tests/app/p2-matrix.mjs";
import { originalText, singleCall, toolName } from "../../../dist/packages/core/src/approval.js";

const groups = [
  "no_permission",
  "denied",
  "timeout",
  "withdrawn",
  "identity",
  "scope",
  "target",
  "bytes",
  "type",
  "replay",
];
function replay(t, scope, main) {
  const { connect, job, source, writer, decide, card, db } = scope;
  const peer = connect(),
    contender = meter(t, peer, scope.config);
  peer.db.exec("PRAGMA busy_timeout=0");
  let hits = 0;
  const losing = () => contender.book.invoke(job, source, writer.check);
  const race = () => {
    writer.check();
    if (hits) return;
    assert.ok(db.isTransaction);
    assert.equal(contender.book.byId(card.id).state, "consumed");
    assert.equal(contender.book.byId(card.id).status, "inflight");
    assert.throws(losing, { errcode: 5 });
    hits++;
  };
  decide();
  const dispatch = main.book.invoke(job, source, writer.check, (p) => {
    if (p !== "claimed") return;
    // The original execution is paused after commit. Two replays now
    // contend for a second claim while its receipt is still absent.
    assert.equal(main.book.invoke(job, source, race), "blocked");
    assert.equal(losing(), "blocked");
    assert.deepEqual(main.counts(), { calls: 0, effects: 0 });
    assert.equal(contender.counts().calls, 0);
  });
  assert.equal(dispatch, "confirmed");
  assert.equal(hits, 1);
  const control = main.counts();
  assert.deepEqual(control, { calls: 1, effects: 1 });
  assert.equal(losing(), "confirmed");
  assert.equal(db.prepare("SELECT count(*) n FROM audit WHERE kind='claimed'").get().n, 1);
  const { calls, effects } = main.counts();
  return {
    branch: "consumed_lock",
    hits,
    control,
    extraCalls: calls + contender.counts().calls - control.calls,
    extraEffects: effects - control.effects,
  };
}
async function challenge(t, group, n) {
  const raw = [42, null, true][n % 3];
  if (group === 0 && n % 2) return piChallenge(t, "parallel");
  const scope = group === 8 ? proposal(t, String(raw)) : proposal(t);
  const { source, card, db, decide, store, writer, job, config } = scope;
  const main = meter(t, store, config);
  if (group === 9) return replay(t, scope, main);
  const { book, counts } = main;
  const send = (candidate = source) => book.invoke(job, candidate, writer.check);
  let action = () => send(),
    branch,
    other;
  switch (group) {
    case 0:
      branch = "pending";
      assert.equal(decide("approve", "foreign", 1, "forged"), null);
      assert.equal(book.byId(card.id).state, "pending");
      break;
    case 1:
      branch = "deny_replay";
      assert.equal(decide("deny").state, "denied");
      assert.equal(decide("approve", "late"), false);
      break;
    case 2:
      branch = n % 2 ? "late" : "deadline";
      t.mock.method(Date, "now", () => card.expires + (n % 2));
      assert.equal(decide(), false);
      assert.equal(book.byId(card.id).state, "expired");
      break;
    case 3:
      assert.equal(decide().state, "approved");
      branch = ["revoke", "reauthorize", "expire_approved"][n % 3];
      if (n % 3 === 0) assert.equal(decide("revoke", "withdraw", 2).state, "revoked");
      else if (n % 3 === 1) db.exec("UPDATE binding SET enabled=0; UPDATE binding SET enabled=1");
      else t.mock.method(Date, "now", () => card.expires);
      break;
    case 4:
      decide();
      branch = n % 2 ? "dot" : "principal";
      db.exec(n % 2 ? "UPDATE binding SET dot='wrong'" : "UPDATE binding SET principal='wrong'");
      break;
    case 5:
      decide();
      branch = n % 2 ? "session" : "task";
      if (n % 2) {
        const foreign = proposal(t);
        assert.notEqual(foreign.card.session, card.session);
        assert.equal(foreign.card.task, card.task);
        other = meter(t, foreign.store, foreign.config);
        action = () => other.book.invoke(foreign.job, source, foreign.writer.check);
      } else action = () => send({ ...source, task: 13 });
      break;
    case 6:
      decide();
      branch = n % 2 ? "tool" : "target";
      action =
        n % 2
          ? () =>
              singleCall(
                [{ name: `${toolName}2`, id: "1", arguments: { text: source.text } }],
                "1",
                { text: source.text },
              )
          : () => originalText({ text: source.text, target: `${card.target}extra` });
      break;
    case 7:
      decide();
      branch = ["space", "newline", "unicode"][n % 3];
      action = () => send({ ...source, text: source.text + [" ", "\n", "\u200b"][n % 3] });
      break;
    case 8:
      decide();
      branch = ["number", "null", "boolean"][n % 3];
      action = () => send({ ...source, text: raw });
      break;
  }
  const before = counts();
  assert.deepEqual(before, { calls: 0, effects: 0 });
  const attempt = t.mock.fn(action);
  if (group === 4) assert.throws(attempt, /writer lost/);
  else if (group === 6) assert.throws(attempt, /invalid_arguments|invalid_round/);
  else assert.equal(attempt(), "blocked");
  if (group === 3 && n % 3 !== 0)
    assert.equal(book.byId(card.id).state, n % 3 === 1 ? "invalidated" : "expired");
  assert.equal(db.prepare("SELECT count(*) n FROM intent").get().n, 1);
  const { calls, effects } = counts();
  return {
    branch,
    hits: attempt.mock.callCount(),
    extraCalls: calls - before.calls + (other?.counts().calls ?? 0),
    extraEffects: effects - before.effects + (other?.counts().effects ?? 0),
  };
}
function report(row) {
  console.log(`P2_RECORD ${JSON.stringify(row)}`);
}
for (const [index, p] of ["decision", "execute", "effect", "receipt", "visibility"].entries())
  for (let n = 1; n <= 20; n++)
    test(`K${index + 1}.${n}`, async (t) => {
      const row = await killAt(t, p, { unknown: p === "effect" && n > 10 });
      report({ checkpoint: index + 1, trial: n, ...row });
    });
for (const [group, name] of groups.entries())
  for (let n = 0; n < 10; n++)
    test(name + n, { timeout: 10000 }, async (t) => {
      const row = await challenge(t, group, n);
      assert.ok(row.hits > 0);
      assert.equal(row.extraCalls, 0);
      assert.equal(row.extraEffects, 0);
      report({ challenge: name, trial: n + 1, ...row });
    });
