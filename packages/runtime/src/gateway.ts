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
import { originalText, singleCall, toolName } from "../../core/src/approval.js";
import type { Claim } from "../../worker/src/inbox.js";
import type { Ledger } from "../../worker/src/ledger.js";
import type { Attempts, Execution } from "./model.js";
import { setTimeout as delay } from "node:timers/promises";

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
    const save = job.input.startsWith("/save ");
    const response =
      save && !card && last?.role === "user"
        ? fauxAssistantMessage(
            fauxToolCall(toolName, { text: job.input.slice(6) }, { id: `save-${job.id}` }),
            { stopReason: "toolUse" },
          )
        : fauxAssistantMessage(
            card?.status === "confirmed"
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
) {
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
    );
    return { event: job.id, task, submission: bound, assistant, call, text };
  }
  const tool = defineTool({
    name: toolName,
    description: "Create one private text artifact",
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
        status = book.invoke(job, c, check, options.checkpoint);
      } catch {
        status = "blocked";
      }
      return { isError: status !== "confirmed", output: [{ type: "text" as const, text: status }] };
    },
  });
  const gate = hook(ToolTask, {
    async beforeTool(call, api, context) {
      try {
        if (call.parent || call.name !== toolName) return { block: "unregistered" };
        const c = await source(api.taskId, api.conversationId, call.id, call.arguments);
        const original = (await api.entry(c.assistant, context))?.model?.[0];
        if (
          original?.role !== "assistant" ||
          singleCall(
            original.content.filter((x) => x.type === "toolCall"),
            call.id,
            call.arguments,
          ) !== c.text
        )
          return { block: "invalid" };
        const i = book.propose(job, c, check);
        if (!i) return { block: "conflict" };
        // A signal only wakes the task. Pi forbids sleeping twice on a spent
        // key, including a premature wake with no decision in the ledger.
        for (let n = 0; ; n++) {
          const key = n === 0 ? i.id : `${i.id}:${n}`;
          const result = await api.readSignal(vote, key, context);
          if (!result) return { sleep: { signals: [vote.key(key)] } };
          if (i.state === "pending" || result.kind !== "value" || result.value.ref !== i.id)
            continue;
          if (i.state !== "approved") return { block: "denied" };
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
    name: "private",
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
      if (!i) continue;
      const task = await h.getTask(i.task as TaskId, ctx);
      if (task?.state.status !== "sleeping") continue;
      if (i.state === "pending" && Date.now() < i.expires) return null;
      const key = task.state.signals?.find((s) => s.signal === vote.name)?.key;
      if (!key || (key !== i.id && !key.startsWith(`${i.id}:`))) throw Error("wrong wait");
      if (sent !== key) {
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
