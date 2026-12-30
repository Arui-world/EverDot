import { memoryTool } from "../../core/src/memory.js";
import {
  openGoalStorage,
  stepPath,
  verifyHistory,
  validateMarker,
  type Mapping,
} from "./goal-store.js";
import { recoverRequests } from "../../worker/src/goal-billing.js";
import { goalModel } from "./goal-model.js";
import { contextFor, privateStep } from "../../core/src/goal.js";
import { live, paused, getGoal } from "../../worker/src/goals.js";
import { rebuild } from "../../worker/src/browser-results.js";
import {
  completionEvidence,
  records,
  manifest,
  finishGoal,
  verifyArtifact,
} from "../../worker/src/goal-results.js";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  Harness,
  SessionFailed,
  type SettledSubmissionRecord,
  createRegistry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { acquireWriter } from "../../worker/src/writer.js";
import { gateway, privateModel } from "./gateway.js";
import { browserRunner, type BrowserRunner } from "./browser.js";
import { browserTool, toolName } from "../../core/src/approval.js";
import { diagnostic } from "../../worker/src/log.js";
import type { Store, Claim, Consumer } from "../../worker/src/inbox.js";
import { attempts, localModel, type Execution } from "./model.js";
import { qwen, qwenProvider } from "./qwen.js";

// Only this module ever obtains writable SDK handles. No caller supplies a file name.
export function inspectSession(store: Store, worker: Consumer, job: Claim) {
  return access(store, worker, job);
}
const reopen = Symbol("reopen");
class ControlWriteFailure extends Error {}

// A rolled-back control write says nothing about the Pi Session. Preserve the
// original exception across the receipt retry, without freezing the Inbox.
function controlWrite(store: Store, check: () => void, change: () => void) {
  try {
    store.write(() => {
      check();
      change();
      check();
    });
  } catch (cause) {
    throw new ControlWriteFailure("control write failed", { cause });
  }
}

export async function execute(store: Store, worker: Consumer, job: Claim, options: Execution) {
  const result = await access(store, worker, job, options, true);
  // A failed storage call seals the Pi Session. Only reopen after close and release succeeded.
  return result === reopen ? access(store, worker, job, options) : result;
}
async function access(
  store: Store,
  worker: Consumer,
  job: Claim,
  options?: Execution,
  canReopen = false,
) {
  const writer = acquireWriter(store, worker, job);
  if (!writer) return null;
  let storage: Awaited<ReturnType<typeof openNodeSqliteStorage>> | undefined;
  let harness: Harness | undefined;
  let browser: BrowserRunner | undefined;
  let closing: Promise<void> | undefined;
  try {
    writer.check();
    const p = job.goal;
    if (
      !!store.browser !==
      (p?.spec.result === "browser_read" || p?.spec.result === "browser_register")
    )
      throw Error("browser gateway unavailable");
    const mapping = store.db
      .prepare("SELECT phase,fileId,root,marker FROM goal_step WHERE event=?")
      .get(job.id) as Mapping | undefined;
    if (
      !!p !== !!mapping ||
      (p && (!options || options.qwen || !mapping?.marker || contextFor(p) !== job.input))
    )
      throw Error("invalid goal execution");
    if (p && mapping) {
      if (
        !store.write(() => {
          writer.check();
          return recoverRequests(store, job.id);
        })
      )
        throw Error("unconfirmed generation");
      const goal = getGoal(store.db, p.id);
      if (!goal || !live(store.db, job)) throw Error("inactive goal");
      if (!store.browser) manifest(store, goal, p.ordinal - 1);
      else if (options) {
        if (p.ordinal > 1) rebuild(store, goal, records(store, p.id));
        browser = await browserRunner(store, job, writer, options);
      }
      validateMarker(mapping, store.session, job.id, p.id, p.ordinal);
      verifyHistory(store, job, writer.check);
      writer.check();
      options?.checkpoint?.("mapping");
      storage = await openGoalStorage(
        stepPath(writer.path, job.id),
        mapping,
        (id) =>
          controlWrite(store, writer.check, () => {
            if (
              store.db
                .prepare(
                  "UPDATE goal_step SET phase='initializing',fileId=? WHERE event=? AND phase='allocated'",
                )
                .run(id, job.id).changes !== 1
            )
              throw Error("already initialized");
          }),
        options?.checkpoint,
      );
    } else storage = await openNodeSqliteStorage(writer.path);
    writer.check();
    if (store.approvals && options?.qwen) throw Error("private mode is local");
    const gate =
      store.approvals && options && (!p || privateStep(p) || browser)
        ? gateway(store.approvals, job, writer.check, () => harness, storage, options, browser)
        : undefined;
    const models = createModels();
    const seal = () => {
      // Seal Pi synchronously before it can commit an audit failure as unanswered.
      // Joining here would wait for this very provider. The finally block joins instead.
      if (harness && !closing) {
        closing = harness.close(ctx);
        void closing.catch(() => diagnostic(store, job.id, "session_close_failed"));
      }
    };
    const audit = attempts(store, job, writer.check, seal);
    const model = options?.qwen ? qwen : { provider: "faux", modelId: "faux-1" };
    if (options?.qwen) {
      models.setProvider(qwenProvider(audit, job, writer.check, options.qwen));
    } else {
      const faux = fauxProvider();
      const provider = faux.provider;
      const runner = browser;
      models.setProvider(
        runner
          ? {
              ...provider,
              stream: (model, context, options) =>
                provider.stream(model, runner.project(context, seal), options),
              streamSimple: (model, context, options) =>
                provider.streamSimple(model, runner.project(context, seal), options),
            }
          : provider,
      );
      if (options) {
        if (browser) faux.setResponses(Array(13).fill(browser.model(seal)));
        else if (p) faux.setResponses(Array(3).fill(goalModel(store, job, writer, options, seal)));
        else if (store.approvals)
          faux.setResponses(Array(3).fill(privateModel(store.approvals, job, audit, options)));
        else {
          const respond = localModel(audit, job, options);
          faux.setResponses([
            async (...args) => {
              const response = await respond(...args);
              await options.barrier?.("returned");
              return response;
            },
          ]);
        }
      }
    }
    harness = await Harness.open(
      storage,
      {
        models,
        registry: gate?.registry ?? createRegistry(),
        settings: {
          // A sealed Goal is reopened only after recoverRequests has classified every
          // request. The local provider replays settled receipts without a second call.
          ...(store.memory ? { compaction: { enabled: false } } : {}),
          retry: { enabled: !!p || (!options?.qwen && !gate), maxRetries: 1, baseDelayMs: 10 },
        },
        onReport: () => diagnostic(store, job.id, "session_report"),
      },
      ctx,
    );
    writer.check();
    const root = await harness.root(ctx, {
      agent: { model },
      init: async (tx, id) => {
        await tx.appendEntry(id, {
          kind: "everdot.binding",
          data: mapping?.marker ?? store.session,
        });
      },
    });
    writer.check();
    const view = await harness.inspect(ctx);
    if (options) {
      const { db } = store;
      function review() {
        return worker.settle(job, "review", "reconcile", () => writer?.check());
      }
      const first = await root.entries({ order: "ascending" }, 10, undefined, ctx);
      const agent = await root.agent(ctx);
      if (
        agent.model?.provider !== model.provider ||
        agent.model.modelId !== model.modelId ||
        (gate
          ? agent.tools.length !== 1 ||
            agent.tools[0]?.name !==
              (store.memory ? memoryTool : browser ? browserTool : toolName) ||
            agent.extensions.length !== 1
          : agent.tools.length) ||
        agent.deferred.length ||
        agent.callable.length
      )
        return review();
      const binding = first.items.find((e) => e.kind === "everdot.binding");
      if (binding?.data !== (mapping?.marker ?? store.session)) return review();
      if (mapping) {
        options.checkpoint?.("root");
        if (!mapping.root) {
          controlWrite(store, writer.check, () => {
            if (
              db
                .prepare(
                  "UPDATE goal_step SET phase='ready',root=? WHERE event=? AND phase='initializing'",
                )
                .run(root.id, job.id).changes !== 1
            )
              throw Error("lost mapping");
          });
        } else if (mapping.root !== root.id) return review();
        options.checkpoint?.("ready");
      }
      const prior = p
        ? null
        : db
            .prepare(
              "SELECT id,submission FROM event WHERE NOT EXISTS(SELECT 1 FROM goal_step s WHERE s.event=event.id) AND submission IS NOT NULL AND seq<(SELECT seq FROM event WHERE id=?) ORDER BY seq DESC LIMIT 1",
            )
            .get(job.id);
      if (
        prior &&
        (await storage.submissionByRequest(root.id, prior.id as string, ctx))?.id !==
          prior.submission
      )
        return review();
      controlWrite(store, writer.check, () => {
        db.prepare(
          "UPDATE attempt SET state='interrupted',finished=? WHERE event=? AND state='started'",
        ).run(Date.now(), job.id);
        if (db.prepare("SELECT 1 FROM attempt WHERE event=? AND state='started'").get(job.id))
          throw Error("attempt recovery incomplete");
      });
      let expected = job.submission;
      let completed: SettledSubmissionRecord;
      for (let pass = 0; ; pass++) {
        writer.check();
        const saved = await storage.submissionByRequest(root.id, job.id, ctx);
        if (expected !== null && saved?.id !== expected) return review();
        if (!saved && store.memory?.lostAuthority(job.id))
          return worker.settle(job, "failed", "authority", writer.check);
        if (mapping?.phase === "mapped" && (!saved || expected === null)) return review();
        const mapped = db
          .prepare("SELECT submission FROM event WHERE id=?")
          .get(job.id)?.submission;
        if (mapped !== null && mapped !== saved?.id) return review();
        if (
          options.qwen &&
          pass === 0 &&
          saved?.status !== "done" &&
          db.prepare("SELECT 1 FROM attempt WHERE event=?").get(job.id)
        )
          return review();
        if (saved && (saved.type !== "input" || saved.status === "queued")) return review();
        if (saved?.entry) {
          const message = (await storage.entry(root.id, saved.entry, ctx))?.entry.model?.[0];
          if (!message || message.role !== "user") return review();
          const text =
            typeof message.content === "string"
              ? message.content
              : message.content[0]?.type === "text"
                ? message.content[0].text
                : null;
          if (text !== job.input) return review();
        }
        const snapshot = pass ? await harness.inspect(ctx) : view;
        if (snapshot.submissions.some((s) => s.requestId !== job.id)) return review();
        if (
          !saved &&
          (snapshot.tasks.length || db.prepare("SELECT 1 FROM attempt WHERE event=?").get(job.id))
        )
          return review();
        controlWrite(store, writer.check, () => {
          const result = db
            .prepare("UPDATE run SET phase=? WHERE id=?")
            .run(saved?.status ?? "submit", job.run);
          if (result.changes !== 1) throw Error("phase not recorded");
        });
        writer.check();
        try {
          if (p && !live(db, job)) throw Error("inactive goal");
          if (p && !saved)
            controlWrite(store, writer.check, () => {
              if (
                !live(db, job) ||
                db
                  .prepare(
                    "UPDATE goal_step SET phase='submitting' WHERE event=? AND phase IN ('ready','submitting')",
                  )
                  .run(job.id).changes !== 1
              )
                throw Error("wrong phase");
            });
          const submission = saved
            ? await harness.submission(saved.id, ctx)
            : await root.submit(
                { type: "input", requestId: job.id, content: job.input, whenBusy: "reject" },
                ctx,
              );
          if (!submission) return review();
          expected = submission.id;
          if (p) options.checkpoint?.("submitted");
          await options.barrier?.("submitted");
          controlWrite(store, writer.check, () => {
            if (
              db
                .prepare(
                  "UPDATE event SET submission=? WHERE id=? AND (submission IS NULL OR submission=?)",
                )
                .run(submission.id, job.id, submission.id).changes !== 1
            )
              throw Error("mapping conflict");
            if (
              p &&
              db
                .prepare(
                  "UPDATE goal_step SET phase='mapped' WHERE event=? AND phase IN ('submitting','mapped')",
                )
                .run(job.id).changes !== 1
            )
              throw Error("invalid phase");
          });
          writer.check();
          gate?.bind(submission.id);
          if (saved?.status === "placed") harness.resume();
          const result = gate ? await gate.wait(harness, submission) : await submission.wait(ctx);
          if (!result) {
            closing = harness.close(ctx);
            await closing;
            return worker.settle(job, "pending", null, () => {
              writer.check();
              if (p && store.approvals?.byEvent(job.id)?.state === "pending")
                db.prepare(
                  "UPDATE goal SET state='waiting_approval',revision=revision+1,changed=? WHERE id=? AND state='running'",
                ).run(Date.now(), p.id);
              db.prepare(
                "UPDATE approval SET parked=1 WHERE id=(SELECT id FROM intent WHERE event=?)",
              ).run(job.id);
              db.prepare("UPDATE run SET phase=? WHERE id=?").run(
                paused(db, job) ? "paused" : "waiting_approval",
                job.run,
              );
            });
          }
          completed = result;
          break;
        } catch (error) {
          // A lost receipt does not prove absence. Re-read the original request and
          // its input before attaching to it or making a single same-key resubmit.
          if (closing || pass || error instanceof SessionFailed) throw error;
          writer.check();
        }
      }
      writer.check();
      if (p && !live(db, job)) return worker.settle(job, "pending", null, writer.check);
      const card = store.approvals?.byEvent(job.id);
      if (card?.status === "unknown" || card?.status === "inflight")
        return worker.settle(job, "pending", "unknown", writer.check);
      if (store.memory?.lostAuthority(job.id))
        return worker.settle(job, "failed", "authority", writer.check);
      if (card?.status === "confirmed") store.approvals?.verify(card);
      if (card && (card.state === "pending" || card.state === "approved")) return review();
      if (completed.type !== "input" || completed.requestId !== job.id) return review();
      if (completed.status !== "done") {
        if (p || options.qwen) return review();
        const last = db
          .prepare("SELECT state FROM attempt WHERE event=? ORDER BY id DESC LIMIT 1")
          .get(job.id);
        const used = db.prepare("SELECT count(*) n FROM attempt WHERE event=?").get(job.id)
          ?.n as number;
        const modelFailed = last?.state === "failed" || last?.state === "timeout";
        const exhausted = used >= 2 || Date.now() >= job.created + 1800000;
        if (!modelFailed && !exhausted) return review();
        return worker.settle(
          job,
          "failed",
          modelFailed ? "generation_failed" : "budget_exhausted",
          writer.check,
        );
      }
      const entry = (await storage.entry(root.id, completed.answer, ctx))?.entry;
      const answer = entry?.model?.[0];
      if (
        !entry?.byTaskId ||
        answer?.role !== "assistant" ||
        answer.content.length !== 1 ||
        answer.content[0]?.type !== "text"
      )
        return review();
      const text = answer.content[0].text;
      const task = entry.byTaskId;
      await options.barrier?.("settled");
      const proof = browser
        ? completionEvidence(store, job, task, Number(completed.answer), text)
        : undefined;
      const artifact = p && privateStep(p) ? verifyArtifact(store, job.id, p.spec) : undefined;
      return worker.settle(job, "done", null, () => {
        writer.check();
        db.prepare("UPDATE event SET task=? WHERE id=?").run(task, job.id);
        if (p)
          finishGoal(
            store,
            job,
            Number(completed.answer),
            task,
            text,
            options.publish,
            proof,
            artifact,
          );
        else {
          if (store.approvals) store.approvals.audit(job.id, job.run, "worker", "outbox");
          options.publish(text);
        }
        writer.check();
      });
    }
    return { generation: writer.generation, conversation: root.id, active: view.tasks.length };
  } catch (error) {
    if (job.goal && options && worker.current(job)) {
      if (!closing && harness) closing = harness.close(ctx);
      if (closing) await closing;
      const clear = store.write(() => {
        writer.check();
        return recoverRequests(store, job.id);
      });
      const effect = store.approvals?.byEvent(job.id)?.status;
      if (clear && (effect === "unknown" || effect === "inflight"))
        return worker.settle(job, "pending", "unknown", writer.check);
      const inactive = !live(store.db, job);
      if (inactive && clear) return worker.settle(job, "pending", null, writer.check);
      if (clear && error instanceof ControlWriteFailure) throw error.cause;
      return worker.settle(job, "review", "reconcile", writer.check);
    }
    if (error instanceof ControlWriteFailure) throw error.cause;
    // An unreadable Session cannot establish the outcome of an earlier submission.
    // Only the still-current owner may stop the queue for reconciliation.
    if (!closing && options && worker.current(job)) {
      if (canReopen && harness) {
        closing = harness.close(ctx);
        await closing;
        if ((await harness.closed).kind === "failed") return reopen;
      }
      worker.settle(job, "review", "session_unavailable", writer.check);
    }
    throw error;
  } finally {
    // A rejected close deliberately skips release. A new process may retry after exit.
    if (closing) await closing;
    else if (harness) await harness.close(ctx);
    else if (storage) await storage.close(ctx);
    try {
      await browser?.close();
    } finally {
      writer.release();
    }
  }
}
