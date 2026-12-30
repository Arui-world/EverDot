import { memoryTool } from "../../core/src/memory.js";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { obj, str } from "@earendil-works/pi-schema";
import {
  createRegistry,
  defineExtension,
  defineSignal,
  defineTool,
  hook,
  ToolTask,
  type EntryId,
  type Harness,
  type Storage,
  type TaskId,
  type ConversationId,
  type Submission,
} from "@earendil-works/pi-durable";
import {
  browserTool,
  originalText,
  singleCall,
  toolName as privateName,
} from "../../core/src/approval.js";
import type { Claim } from "../../worker/src/inbox.js";
import type { Ledger } from "../../worker/src/ledger.js";
import type { Attempts, Execution } from "./model.js";
import { setTimeout as delay } from "node:timers/promises";

const resumeGoal = defineSignal({
  name: "everdot.resume",
  version: 1,
  schema: obj({ ref: str() }),
});
const vote = defineSignal({ name: "everdot.decision", version: 1, schema: obj({ ref: str() }) });
export function privateModel(
  book: Ledger,
  job: Claim,
  audit: Attempts,
  options: Execution,
): FauxResponseFactory {
  return ({ messages }) => {
    const card = book.byEvent(job.id);
    const fail = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "blocked" });
    if (
      card &&
      !["denied", "expired", "revoked", "invalidated"].includes(card.state) &&
      card.status !== "confirmed"
    )
      return fail();
    const attempt = audit.begin(2);
    if (attempt === null) return fail();
    options.checkpoint?.("generation");
    const last = messages.at(-1);
    const memory = book.memory;
    const save = memory ? !!memory.change(job.id) : job.input.startsWith("/save ");
    const response =
      save && !card && last?.role === "user"
        ? fauxAssistantMessage(
            fauxToolCall(
              memory ? memoryTool : privateName,
              { text: memory ? job.input : job.input.slice(6) },
              { id: `save-${job.id}` },
            ),
            { stopReason: "toolUse" },
          )
        : fauxAssistantMessage(
            memory
              ? save
                ? card?.status === "confirmed"
                  ? "memory_confirmed"
                  : "memory_not_applied"
                : "已记录消息"
              : card?.status === "confirmed"
                ? "已保存私有文本。"
                : save
                  ? "未写入私有文本。"
                  : "本地模式仅支持 /save 文本。",
          );
    audit.finish(attempt, "returned");
    return response;
  };
}

export function gateway(
  book: Ledger,
  job: Claim,
  check: () => void,
  handle: () => Harness | undefined,
  storage: Storage,
  options: Execution,
  browser?: import("./browser.js").BrowserRunner,
) {
  const toolName = book.memory ? memoryTool : browser ? browserTool : privateName;
  const registry = createRegistry();
  let bound: number | undefined;
  async function source(task: TaskId, conversation: ConversationId, call: string, args: unknown) {
    check();
    const h = handle();
    if (!h || !bound) throw Error("unbound");
    const record = await h.getTask(task, ctx);
    const input = record?.input;
    if (
      record?.kind !== "pi.tool" ||
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      input.kind !== "model" ||
      input.callId !== call ||
      typeof input.assistant !== "number" ||
      input.unoffered
    )
      throw Error("wrong call");
    const assistant = input.assistant as EntryId;
    const entry = (await storage.entry(conversation, assistant, ctx))?.entry;
    const response = entry?.model?.[0];
    const submission = await storage.submissionByRequest(conversation, job.id, ctx);
    if (
      response?.role !== "assistant" ||
      response.stopReason !== "toolUse" ||
      submission?.id !== bound ||
      submission.status !== "placed"
    )
      throw Error("wrong round");
    const text = singleCall(
      response.content.filter((c) => c.type === "toolCall"),
      call,
      args,
      toolName,
    );
    return { event: job.id, task, submission: bound, assistant, call, text };
  }
  const parkKey = () => `${job.id}:${job.goal?.generation}`;
  const hold = () => job.goal && book.isPaused(job);
  const park = () => ({
    kind: "sleep" as const,
    signals: [resumeGoal.key(parkKey())],
    checkpoint: parkKey(),
  });
  const sleep = () => ({ sleep: { signals: [resumeGoal.key(parkKey())] } });
  const tool = defineTool({
    name: toolName,
    description: book.memory
      ? "Apply one authorized memory change"
      : browser
        ? "Perform the next activity operation"
        : "Create one private text artifact",
    parameters: obj({ text: str() }),
    callers: ["model"],
    replay: "safe",
    prepareArguments(raw) {
      return { text: originalText(raw) };
    },
    async execute(args, api) {
      let status = "blocked";
      try {
        const c = await source(api.taskId, api.conversationId, api.callId, args);
        options.checkpoint?.("execute");
        status = browser ? await browser.invoke(c) : book.invoke(job, c, check, options.checkpoint);
      } catch {
        status = "blocked";
      }
      if (status === "blocked" && hold() && !book.byEvent(job.id)?.claimed) return park();
      return { isError: status !== "confirmed", output: [{ type: "text" as const, text: status }] };
    },
  });
  const gate = hook(ToolTask, {
    async beforeTool(call, api, context) {
      try {
        if (call.parent || call.name !== toolName) return { block: "unregistered" };
        const c = await source(api.taskId, api.conversationId, call.id, call.arguments);
        if (browser) options.checkpoint?.("browser_proposal");
        const original = (await api.entry(c.assistant, context))?.model?.[0];
        if (
          original?.role !== "assistant" ||
          singleCall(
            original.content.filter((x) => x.type === "toolCall"),
            call.id,
            call.arguments,
            toolName,
          ) !== c.text
        )
          return { block: "invalid" };
        if (browser?.read(c)) {
          if (hold()) return sleep();
          return { arguments: { text: c.text } };
        }
        if (job.goal) options.checkpoint?.("before_proposal");
        if (hold()) return sleep();
        const i = book.propose(job, browser ? browser.freeze(c) : c, check);
        if (!i && hold()) return sleep();
        if (!i) return { block: "conflict" };
        if (book.memory && i.state === "invalidated") return { block: "invalidated" };
        // A signal only wakes the task. Pi forbids sleeping twice on a spent
        // key, including a premature wake with no decision in the ledger.
        for (let n = 0; ; n++) {
          const key = n === 0 ? i.id : `${i.id}:${n}`;
          const result = await api.readSignal(vote, key, context);
          if (!result) return { sleep: { signals: [vote.key(key)] } };
          if (i.state === "pending" || result.kind !== "value" || result.value.ref !== i.id)
            continue;
          if (i.state !== "approved") return { block: "denied" };
          if (job.goal) options.checkpoint?.("awake");
          if (hold()) return sleep();
          return { arguments: { text: c.text } };
        }
      } catch {
        return { block: "invalid" };
      }
    },
  });
  // Expose only Pi's RegistryReader. A same-name install would otherwise
  // replace the gate without changing the agent's extension or tool count.
  Object.freeze(gate.handlers);
  const extension = defineExtension({
    name: book.memory ? "memory" : browser ? "activity" : "private",
    tools: Object.freeze([Object.freeze(tool)]),
    hooks: Object.freeze([Object.freeze(gate)]),
  });
  registry.install(Object.freeze(extension));
  const snapshot = registry.snapshot();
  Object.freeze(snapshot.installed());
  Object.freeze(snapshot);
  const reader = Object.freeze({
    snapshot: () => snapshot,
    subscribe: registry.subscribe.bind(registry),
  });
  async function wait(h: Harness, submission: Submission) {
    bound = submission.id;
    const done = submission.wait(ctx);
    let sent: string | undefined;
    for (;;) {
      const completed = await Promise.race([done, delay(15, null)]);
      if (completed) return completed;
      check();
      const i = book.byEvent(job.id);
      if (hold() && !i) return null;
      // A pause before C1 has no approval row yet. Locate only a sleeping
      // tool of this single-event session, then re-enter the full gate.
      if (!i && !job.goal) continue;
      const task = i
        ? await h.getTask(i.task as TaskId, ctx)
        : (await h.inspect(ctx)).tasks.find(
            (t) => t.record.kind === "pi.tool" && t.state.kind === "sleeping",
          )?.record;
      if (task?.state.status !== "sleeping") continue;
      if (hold()) return null;
      if (i?.state === "pending" && Date.now() < i.expires) {
        // Keep the preview only within this same live writer. Relinquishing
        // the claim always destroys it and recovery pays for a fresh replay.
        if (!browser?.hasPreview() || !options.keepPreview?.()) return null;
        await delay(100, null);
        continue;
      }
      const resume = task.state.signals?.find((s) => s.signal === resumeGoal.name)?.key;
      if (resume && job.goal) {
        if (
          !resume.startsWith(`${job.id}:`) ||
          Number(resume.slice(job.id.length + 1)) >= job.goal.generation
        )
          throw Error("wrong resume");
        if (sent !== resume) {
          await h.signal(task.id, resumeGoal, resume, { ref: job.id }, ctx);
          sent = resume;
        }
        continue;
      }
      if (!i) continue;
      const key = task.state.signals?.find((s) => s.signal === vote.name)?.key;
      if (!key || (key !== i.id && !key.startsWith(`${i.id}:`))) throw Error("wrong wait");
      if (sent !== key) {
        if (job.goal) options.checkpoint?.("before_vote");
        if (hold()) return null;
        await h.signal(i.task as TaskId, vote, key, { ref: i.id }, ctx);
        sent = key;
      }
    }
  }
  return {
    registry: reader,
    wait,
    bind: (id: number) => {
      bound = id;
    },
  };
}
