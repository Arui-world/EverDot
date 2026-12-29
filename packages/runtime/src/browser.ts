import { randomUUID } from "node:crypto";
import { normalizeContext, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { browserTool, type Source } from "../../core/src/approval.js";
import { plan, allowance } from "../../core/src/browser.js";
import type { ObjectProof } from "../../core/src/browser-manifest.js";
import { hash } from "../../evidence/src/vault.js";
import { browserEvidence } from "../../worker/src/browser-evidence.js";
import { approvedForm } from "../../worker/src/browser-approval.js";
import type { Claim, Store } from "../../worker/src/inbox.js";
import { live, observe, stopGoal } from "../../worker/src/goals.js";
import { isolatePrevious } from "../../computer/src/docker.js";
import { preview, type Gate } from "../../browser/src/adapter.js";
import { station } from "../../browser/src/station.js";
import { render } from "../../browser/src/template.js";
import {
  operations,
  parameters,
  modelInput,
  pageBefore,
  urlAfter,
} from "../../browser/src/operations.js";
import type { Execution } from "./model.js";
import { localRequest } from "./goal-model.js";

function requireFact(ok: unknown): asserts ok {
  if (!ok) throw Error("browser authorization failed");
}
export async function browserRunner(
  store: Store,
  job: Claim,
  writer: { check(): void; generation: number },
  options: Execution,
) {
  const { db, write } = store,
    p = job.goal,
    binding = store.browser,
    ledger = store.approvals;
  requireFact(
    binding &&
      ledger?.browser &&
      p &&
      (p.spec.result === "browser_read" || p.spec.result === "browser_register"),
  );
  const spec = p.spec,
    steps = plan(spec, p.ordinal),
    calls = operations(spec, p.ordinal, job.id),
    book = ledger,
    scope = binding,
    period = p,
    vault = browserEvidence(store, binding.vault);
  const event = job.id,
    root = scope.instance;
  const check = () => {
    writer.check();
    requireFact(live(db, job));
    if (db.isTransaction) observe(db, Date.now());
  };
  check();
  await isolatePrevious(root);
  const site = station(scope.site);
  let ctx: Awaited<ReturnType<typeof preview>> | undefined;
  async function close() {
    try {
      await ctx?.close();
    } finally {
      site.close();
    }
  }
  try {
    const current = site.conditions(spec.activityId);
    const definition = JSON.stringify(current),
      conditions = hash(definition);
    function requireUnclaimed() {
      requireFact(
        !book.byEvent(event)?.claimed &&
          !db
            .prepare("SELECT 1 FROM browser_claim b JOIN intent i ON b.id=i.id WHERE i.event=?")
            .get(event),
      );
      requireFact(
        !db
          .prepare(`SELECT 1 FROM browser_attempt t JOIN browser_action a ON t.action=a.id
          LEFT JOIN browser_dispatch d ON d.attempt=t.id WHERE t.event=? AND a.name='submit'
          AND (d.attempt IS NULL OR d.consumed IS NOT NULL)`)
          .get(event),
      );
    }
    function discardUnclaimed() {
      check();
      requireUnclaimed();
      db.prepare(`UPDATE browser_dispatch SET state='discarded' WHERE state='open'
          AND attempt IN (SELECT id FROM browser_attempt WHERE event=?)`).run(event);
    }
    function stopChanged() {
      discardUnclaimed();
      stopGoal(db, period.id, "conditions_changed", Date.now());
    }
    const identity = write(() => {
      check();
      db.prepare("INSERT OR IGNORE INTO browser_period VALUES(?,?)").run(event, definition);
      const original = db.prepare("SELECT definition FROM browser_period WHERE event=?").get(event);
      const old = db
        .prepare(
          "SELECT definition FROM browser_period b JOIN goal_step s ON s.event=b.event WHERE s.goal=? AND s.ordinal=1",
        )
        .get(period.id);
      const card = book.byEvent(event);
      if (
        !card?.claimed &&
        (original?.definition !== definition || old?.definition !== definition)
      ) {
        stopChanged();
        return null;
      }
      const id = db.prepare("SELECT authority,dot FROM goal WHERE id=?").get(period.id);
      requireFact(id);
      book.audit(event, job.run, "worker", "previous_endpoints_removed");
      if (!card?.claimed) {
        requireUnclaimed();
        db.prepare(`UPDATE browser_dispatch SET state='discarded' WHERE attempt IN(
       SELECT t.id FROM browser_attempt t JOIN browser_action a ON a.id=t.action LEFT JOIN browser_object o ON o.attempt=t.id
       WHERE t.event=? AND (a.ordinal>6 OR (browser_dispatch.state='open' AND o.source IS NULL)))`).run(
          event,
        );
      }
      return {
        instance: root,
        authority: Number(id.authority),
        dot: String(id.dot),
        goal: period.id,
        version: 1,
        period: period.ordinal,
        event,
        session: store.session,
      };
    });
    requireFact(identity);
    const base = identity;
    const c = JSON.parse(
      String(
        db.prepare("SELECT definition FROM browser_period WHERE event=?").get(event)?.definition,
      ),
    );
    const page = render(c);
    const successes = () =>
      db
        .prepare(`SELECT a.*,d.receipt,t.id AS attempt FROM browser_action a JOIN browser_attempt t ON t.action=a.id
    JOIN browser_dispatch d ON d.attempt=t.id WHERE a.event=? AND d.state='selected' ORDER BY a.ordinal`)
        .all(event);
    function count() {
      const rows = successes();
      requireFact(
        rows.every(
          (r, n) =>
            r.ordinal === n + 1 &&
            r.name === steps[n] &&
            r.call === calls[Math.min(n, 6)]?.id &&
            r.receipt,
        ),
      );
      return rows.length;
    }
    function select(id: string, receipt: string, replay = false) {
      requireFact(
        db
          .prepare("UPDATE browser_dispatch SET receipt=?,state=? WHERE attempt=? AND state='open'")
          .run(receipt, replay ? "discarded" : "selected", id).changes === 1,
      );
    }
    function certifySubmit() {
      const card = book.byEvent(event);
      requireFact(card?.status === "confirmed");
      const { proof } = book.verify(card);
      requireFact("attempt" in proof);
      write(() => {
        writer.check();
        if (count() === 8)
          select(
            proof.attempt,
            JSON.stringify([urlAfter(c, "submit"), hash(JSON.stringify(proof))]),
          );
        requireFact(count() === 9);
      });
    }
    for (const row of db
      .prepare(`SELECT o.id,d.receipt FROM browser_object o JOIN browser_attempt t ON t.id=o.attempt
   JOIN browser_dispatch d ON d.attempt=t.id WHERE t.event=? AND d.state='open' AND o.source IS NOT NULL`)
      .all(event)) {
      const proof = vault.recover(String(row.id), check);
      requireFact(row.receipt && proof.ordinal === count() + 1);
      write(() => {
        check();
        select(proof.attempt, String(row.receipt));
      });
    }
    if (book.byEvent(event)?.status === "confirmed") certifySubmit();
    function validate(source: Source) {
      check();
      const index = calls.findIndex((x) => x.id === source.call && x.text === source.text);
      requireFact(
        source.event === event &&
          index >= 0 &&
          index <= count() &&
          db
            .prepare(
              "SELECT 1 FROM goal_request WHERE event=? AND state='settled' AND receipt=? AND digest=?",
            )
            .get(event, source.text, hash(modelInput(spec, c, index, period.ordinal))),
      );
      return index;
    }
    function verifyPreview() {
      check();
      if (hash(JSON.stringify(site.conditions(spec.activityId))) !== conditions) {
        write(stopChanged);
        throw Error("conditions changed");
      }
      const objects = db
        .prepare(`SELECT o.source FROM browser_object o JOIN browser_attempt t ON o.attempt=t.id
      JOIN browser_dispatch d ON d.attempt=t.id WHERE t.event=? AND d.state='selected' ORDER BY t.seq`)
        .all(event);
      requireFact(objects.length === 2);
      for (const [index, row] of objects.entries()) {
        const obj = JSON.parse(String(row.source)).proof as ObjectProof;
        requireFact(
          obj.type === (index ? "capture" : "download") &&
            obj.event === event &&
            obj.conditions === conditions,
        );
        vault.read(obj, check);
      }
    }
    function freeze(source: Source) {
      requireFact(validate(source) === 6 && count() >= 6);
      return { ...source, text: approvedForm(db, event) };
    }
    let cursor = 0;
    async function dispatch(index: number, source: Source, replay = false) {
      check();
      if (!ctx) ctx = await preview(root, site, spec, period.ordinal, c);
      const step = steps[index];
      requireFact(step && cursor === index);
      const action = db
        .prepare("SELECT * FROM browser_action WHERE event=? AND ordinal=?")
        .get(event, index + 1);
      const input = parameters(spec, event, period.ordinal, index),
        pageId = pageBefore(c, index);
      const key = action?.id ?? randomUUID();
      const task = replay ? Number(action?.task) : source.task,
        call = replay ? String(action?.call) : source.call;
      const original = { ...base, task, call, submission: source.submission, ordinal: index + 1 };
      const form = source.call === calls[6]?.id ? freeze(source) : undefined;
      function active() {
        check();
        if (form) book.ready(job, form, check);
      }
      let reserved: string | undefined;
      let origin: Omit<ObjectProof, "key" | "length" | "digest"> | undefined;
      const gate: Gate = {
        begin(a) {
          const allowed = write(() => {
            active();
            const used = Number(
              db.prepare("SELECT count(*) n FROM browser_attempt WHERE event=?").get(event)?.n,
            );
            if (!allowance("dispatch", used, 1)) {
              stopGoal(db, period.id, "dispatch", Date.now());
              return false;
            }
            requireFact(Date.now() < a.expires && (replay ? index < count() : index === count()));
            if (action)
              requireFact(
                action.name === step &&
                  action.task === task &&
                  action.call === call &&
                  action.submission === source.submission &&
                  action.parameters === input &&
                  action.page === pageId &&
                  action.conditions === conditions,
              );
            else
              db.prepare("INSERT INTO browser_action VALUES(?,?,?,?,?,?,?,?,?,?)").run(
                key,
                event,
                index + 1,
                step,
                source.submission,
                task,
                call,
                input,
                pageId,
                conditions,
              );
            const expires = Math.min(
              a.expires,
              period.deadline,
              book.byEvent(event)?.expires ?? Infinity,
            );
            db.prepare("INSERT INTO browser_attempt VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(
              a.id,
              key,
              event,
              used + 1,
              job.run,
              base.authority,
              period.generation,
              job.epoch,
              writer.generation,
              a.execution,
              a.context,
              expires,
            );
            db.prepare(
              "INSERT INTO browser_dispatch(attempt,expected,effectKey) VALUES(?,?,?)",
            ).run(
              a.id,
              a.request,
              step === "submit" ? (book.byEvent(event)?.effectKey ?? null) : null,
            );
            book.audit(event, job.run, "runtime", `dispatch:${step}`);
            return { generation: period.generation, expires };
          });
          requireFact(allowed);
          if (step === "capture" || step === "download") {
            origin = { ...original, attempt: a.id, page: pageId, conditions, type: step };
            reserved = vault.reserve(origin, active);
          }
          return allowed;
        },
        admit(a, send) {
          write(() => {
            active();
            requireFact(
              db
                .prepare(`SELECT 1 FROM browser_attempt t JOIN browser_dispatch d ON d.attempt=t.id
              WHERE t.id=? AND t.event=? AND t.action=? AND t.execution=? AND t.context=? AND t.run=?
              AND t.writer=? AND t.epoch=? AND t.generation=? AND t.authority=? AND t.expires>?
              AND d.state='open' AND d.held IS NULL AND d.consumed IS NULL
              AND NOT EXISTS (SELECT 1 FROM audit WHERE event=t.event AND kind='admitted:'||t.id)`)
                .get(
                  a.id,
                  event,
                  key,
                  a.execution,
                  a.context,
                  job.run,
                  writer.generation,
                  job.epoch,
                  period.generation,
                  base.authority,
                  Date.now(),
                ),
            );
            book.audit(event, job.run, "runtime", `admitted:${a.id}`);
            // Synchronous handoff only. Never wait for the browser under this lock.
            send();
          });
        },
        held(a, h) {
          write(() => {
            active();
            requireFact(
              db
                .prepare(`UPDATE browser_dispatch SET held=? WHERE attempt=? AND expected=? AND held IS NULL
           AND consumed IS NULL AND state='open' AND EXISTS (SELECT 1 FROM browser_attempt WHERE id=? AND run=? AND execution=? AND context=? AND expires>?)`)
                .run(
                  JSON.stringify(h),
                  a.id,
                  a.request,
                  a.id,
                  job.run,
                  a.execution,
                  a.context,
                  Date.now(),
                ).changes === 1,
            );
          });
          if (step === "submit") options.checkpoint?.("held");
        },
        consume(a, h) {
          if (step === "submit") verifyPreview();
          const permit = write(() => {
            active();
            requireFact(
              db
                .prepare(`SELECT 1 FROM browser_attempt t JOIN browser_dispatch d ON d.attempt=t.id
              WHERE t.id=? AND t.event=? AND t.execution=? AND t.context=? AND t.action=? AND t.writer=?
              AND t.epoch=? AND t.generation=? AND t.run=? AND t.authority=? AND d.expected=? AND t.expires>?`)
                .get(
                  a.id,
                  event,
                  a.execution,
                  a.context,
                  key,
                  writer.generation,
                  job.epoch,
                  period.generation,
                  job.run,
                  base.authority,
                  a.request,
                  Date.now(),
                ),
            );
            if (step === "submit" && form) {
              const result = book.consume(job, form, check, a.id, JSON.stringify(h));
              options.checkpoint?.("claim_pending");
              return result;
            }
            requireFact(
              db
                .prepare(`UPDATE browser_dispatch SET consumed=? WHERE attempt=? AND held=? AND consumed IS NULL AND state='open'
         AND EXISTS (SELECT 1 FROM browser_attempt WHERE id=? AND run=? AND expires>?)`)
                .run(Date.now(), a.id, JSON.stringify(h), a.id, job.run, Date.now()).changes === 1,
            );
            return undefined;
          });
          if (permit) options.checkpoint?.("claimed");
          return permit;
        },
      };
      const result = await ctx.perform(step, gate).catch(async (error) => {
        if (
          !book.byEvent(event)?.claimed &&
          live(db, job) &&
          hash(JSON.stringify(site.conditions(spec.activityId))) !== conditions
        ) {
          await ctx?.close();
          write(stopChanged);
        }
        throw error;
      });
      if (step !== "submit") {
        const receipt = JSON.stringify([result.url, result.dom]);
        if (replay) requireFact(successes()[index]?.receipt === receipt);
        if (origin) {
          requireFact(reserved && result.data);
          write(() => {
            active();
            db.prepare(
              "UPDATE browser_dispatch SET receipt=? WHERE attempt=? AND state='open'",
            ).run(receipt, result.attempt.id);
          });
          vault.save(
            origin,
            page[origin.type],
            [result.data],
            active,
            () => options.checkpoint?.(`synced_${step}`),
            reserved,
          );
        }
        write(() => {
          active();
          select(result.attempt.id, receipt, replay);
        });
      }
      cursor++;
      options.checkpoint?.(`after_${step}`);
    }
    async function invoke(source: Source) {
      const index = validate(source);
      if (index < 6 && count() > index) {
        const a = successes()[index];
        requireFact(a?.task === source.task && a.submission === source.submission);
        return "confirmed";
      }
      if (index === 6) {
        const card = book.byEvent(event);
        if (card?.claimed) {
          requireFact(card.task === source.task && card.call === source.call);
          certifySubmit();
          return "confirmed";
        }
        verifyPreview();
      }
      requireFact(count() === index);
      try {
        if (index === 6) {
          write(() => {
            book.ready(job, freeze(source), check);
            // Keeping the preview skips the normal claimGoal transition.
            db.prepare(`UPDATE goal SET state='running',revision=revision+1,changed=?
              WHERE id=? AND state='waiting_approval'`).run(Date.now(), period.id);
          });
          options.checkpoint?.("approved");
        }
        while (cursor < Math.min(index, 4)) await dispatch(cursor, source, true);
        if (cursor === 4 && index > 4) {
          requireFact(ctx);
          ctx.skipObjects(index === 5 ? 5 : 6);
          cursor = index;
        }
        while (cursor < (index === 6 ? 9 : index + 1)) await dispatch(cursor, source);
      } catch (error) {
        if (index !== 6) throw error;
        const card = book.byEvent(event);
        // Expiry alone cannot prove the POST was never released. Isolate the
        // endpoint, then verify and retire the original permit atomically.
        if (card?.status === "ready" && Date.now() >= card.expires) {
          await ctx?.close();
          write(() => {
            discardUnclaimed();
            book.expireReady(job, freeze(source), check);
          });
        }
        if (card?.status !== "inflight") throw error;
      } finally {
        if (book.byEvent(event)?.status === "inflight") {
          options.checkpoint?.("before_lookup");
          book.lookup(job, writer.check);
        }
      }
      if (index === 6) certifySubmit();
      return "confirmed";
    }
    function project({ messages }: TranscriptContext) {
      check();
      const user = messages.filter((m) => m.role === "user");
      const first = user[0]?.content;
      const input =
        typeof first === "string"
          ? first
          : first?.length === 1 && first[0]?.type === "text"
            ? first[0].text
            : null;
      const index = messages.filter((m) => m.role === "toolResult").length;
      requireFact(
        user.length === 1 &&
          input === job.input &&
          index <= calls.length &&
          messages
            .filter((m) => m.role === "toolResult")
            .every(
              (m, n) =>
                m.toolCallId === calls[n]?.id &&
                m.toolName === browserTool &&
                m.isError === false &&
                m.content.length === 1 &&
                m.content[0]?.type === "text" &&
                m.content[0].text === "confirmed",
            ),
      );
      requireFact(count() === (index === 7 ? 9 : index));
      return normalizeContext({
        messages: [
          {
            role: "user",
            content: modelInput(spec, c, index, period.ordinal),
            timestamp: 0,
          },
        ],
      });
    }
    const model =
      (seal: () => void): FauxResponseFactory =>
      ({ messages }) => {
        try {
          check();
          const selected = count();
          const index = selected === 9 ? 7 : selected;
          const message = messages[0];
          requireFact(
            messages.length === 1 &&
              message?.role === "user" &&
              typeof message.content === "string" &&
              index <= calls.length &&
              message.content === modelInput(spec, c, index, period.ordinal),
          );
          const input = message.content;
          options.browserInput?.(input);
          const call = calls[index],
            expected = call?.text ?? JSON.stringify(["verified", event, period.ordinal]);
          const digest = hash(input);
          const result = localRequest(
            store,
            job,
            writer,
            digest,
            0,
            () => ({ receipt: expected, cost: 0 }),
            options.checkpoint,
          );
          requireFact(result === expected);
          return call
            ? fauxAssistantMessage(
                fauxToolCall(browserTool, { text: call.text }, { id: call.id }),
                { stopReason: "toolUse" },
              )
            : fauxAssistantMessage(result);
        } catch {
          seal();
          return fauxAssistantMessage("", { stopReason: "error", errorMessage: "blocked" });
        }
      };
    return {
      close,
      hasPreview: () => !!ctx && cursor === 6 && live(db, job),
      read: (s: Source) => validate(s) < 6,
      freeze: (source: Source) => {
        if (!book.byEvent(event)?.claimed) verifyPreview();
        return freeze(source);
      },
      invoke,
      project(context: TranscriptContext, seal: () => void) {
        try {
          return project(context);
        } catch (error) {
          // An interrupted generation must remain resumable even when the
          // owner changes before the local provider sees its input.
          seal();
          throw error;
        }
      },
      model,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
export type BrowserRunner = Awaited<ReturnType<typeof browserRunner>>;
