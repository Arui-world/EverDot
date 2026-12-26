import { request } from "node:https";
import type {
  AssistantMessage,
  ProviderStreams,
  TranscriptContext,
  Usage,
} from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Claim } from "../../worker/src/inbox.js";
import type { Attempts } from "./model.js";

const base = "https://cn-beijing.maas.qianwenaiapi.com/compatible-mode/v1";
export const qwen = { provider: "qwen", modelId: "qwen3.8-flash" } as const;
const api = "openai-completions";
const cost = { input: 0.8, output: 2.7, cacheRead: 0.1, cacheWrite: 0 };
type Line = { role: "user" | "assistant"; content: string };
type Completion = { text: string; usage: Usage };
export type QwenCall = (lines: Line[], signal: AbortSignal) => Promise<Completion>;

export function credentials(env: Record<string, string | undefined>) {
  const key = env.QWEN_API_KEY;
  if (
    env.QWEN_BASE_URL !== base ||
    env.QWEN_MODEL !== qwen.modelId ||
    !key ||
    !/^sk-[A-Za-z0-9._-]+$/.test(key)
  )
    throw Error("invalid_configuration");
  return key;
}

// Single HTTPS request. No SDK retries, redirect handling, proxy discovery or error bodies.
export function post(key: string, body: string, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request(
      `${base}/chat/completions`,
      {
        method: "POST",
        agent: false,
        rejectUnauthorized: true,
        signal,
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(Error(`http_${res.statusCode}`));
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 65536) res.destroy(Error("oversize"));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(Error("invalid_json"));
          }
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function tokens(value: unknown, limit: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > limit)
    throw Error("invalid_usage");
  return value;
}
export function completion(raw: unknown): Completion {
  const result = raw as {
    model: string;
    choices: {
      finish_reason: string;
      message: { role: string; content: string; tool_calls?: unknown; function_call?: unknown };
    }[];
    usage: {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  };
  const choice = result?.choices?.[0];
  const msg = choice?.message;
  if (
    result?.model !== qwen.modelId ||
    result.choices.length !== 1 ||
    choice?.finish_reason !== "stop" ||
    msg?.role !== "assistant" ||
    msg.tool_calls != null ||
    msg.function_call != null ||
    typeof msg.content !== "string" ||
    !msg.content.trim() ||
    Buffer.byteLength(msg.content) > 4096
  )
    throw Error("invalid_response");
  const usage = result.usage;
  const prompt = tokens(usage?.prompt_tokens, 991808);
  const output = tokens(usage.completion_tokens, 256);
  const cacheRead = tokens(usage.prompt_tokens_details?.cached_tokens ?? 0, prompt);
  if (!prompt || !output || usage.total_tokens !== prompt + output) throw Error("invalid_usage");
  const input = prompt - cacheRead;
  // Pi usage.cost is USD. Keep CNY accounting separate in the evaluation ledger.
  return {
    text: msg.content,
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite: 0,
      totalTokens: prompt + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

export function estimateCny(usage: Usage) {
  return (
    (usage.input * cost.input + usage.output * cost.output + usage.cacheRead * cost.cacheRead) / 1e6
  );
}

function transcript(ctx: TranscriptContext): Line[] {
  const lines: Line[] = [];
  for (const m of ctx.messages) {
    if (m.role === "system") continue;
    if (m.role !== "user" && m.role !== "assistant") throw Error("unexpected_role");
    const content =
      typeof m.content === "string"
        ? m.content
        : m.content.length === 1 && m.content[0]?.type === "text"
          ? m.content[0].text
          : null;
    if (content === null) throw Error("unexpected_content");
    lines.push({ role: m.role, content });
  }
  return lines;
}

export function qwenProvider(audit: Attempts, job: Claim, check: () => void, call: QwenCall) {
  async function generate(ctx: TranscriptContext, cancel?: AbortSignal) {
    const lines = transcript(ctx);
    const remaining = job.created + 1800000 - Date.now();
    if (remaining <= 0 || lines.at(-1)?.content !== job.input) throw Error("invalid_task");
    const timeout = AbortSignal.timeout(Math.min(30000, remaining));
    const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
    const id = audit.begin(1);
    if (id === null) throw Error("attempt_limit");
    let state = "unknown";
    try {
      check();
      signal.throwIfAborted();
      const result = await call(lines, signal);
      signal.throwIfAborted();
      state = "returned";
      return result;
    } finally {
      audit.finish(id, timeout.aborted ? "timeout" : state);
    }
  }
  const stream: ProviderStreams["stream"] = (_model, ctx, options) => {
    const out = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant",
      provider: qwen.provider,
      api,
      model: qwen.modelId,
      content: [],
      timestamp: Date.now(),
      stopReason: "pending",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    void generate(ctx, options?.signal).then(
      ({ text, usage }) => {
        out.push({ type: "start", partial: message });
        const block = { type: "text" as const, text: "" };
        message.content.push(block);
        out.push({ type: "text_start", contentIndex: 0, partial: message });
        block.text = text;
        out.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
        out.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
        message.usage = usage;
        message.stopReason = "stop";
        out.push({ type: "done", reason: "stop", message });
      },
      () => {
        message.stopReason = "error";
        message.errorMessage = "provider_unavailable";
        out.push({ type: "error", reason: "error", error: message });
      },
    );
    return out;
  };
  return createProvider({
    id: qwen.provider,
    auth: { apiKey: { name: "Qwen", resolve: async () => ({ auth: {} }) } },
    models: [
      {
        id: qwen.modelId,
        name: qwen.modelId,
        provider: qwen.provider,
        api,
        baseUrl: base,
        input: ["text"],
        reasoning: false,
        contextWindow: 1000000,
        maxTokens: 256,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    api: { stream, streamSimple: stream },
  });
}
