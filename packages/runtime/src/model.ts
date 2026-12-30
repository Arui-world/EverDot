import {
  fauxAssistantMessage,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import type { Store, Claim } from "../../worker/src/inbox.js";
import type { QwenCall } from "./qwen.js";

export type Execution = {
  qwen?: QwenCall;
  // Local test dependency only. No endpoint, credentials or tools are resolved from messages.
  respond?: (text: string, turn: number) => Promise<string>;
  timeoutMs?: number;
  barrier?: (point: string) => Promise<void>;
  publish: (result: string) => undefined;
  checkpoint?: (point: string) => void;
  keepPreview?: () => boolean;
  browserInput?: (projection: string) => void;
  // Offline evaluation only. Capture admitted inputs without persisting content.
  memoryInput?: (block: string) => void;
  goalInputDigests?: string[];
};

// Keep storage/ownership failures outside the provider's model-error path.
export function attempts(store: Store, job: Claim, check: () => void, interrupt: () => void) {
  const { db, write } = store;
  function audit<T>(change: () => T) {
    try {
      return write(() => {
        check();
        const result = change();
        check();
        return result;
      });
    } catch (error) {
      interrupt();
      throw error;
    }
  }
  function begin(limit: number) {
    return audit(() => {
      if (store.memory?.lostAuthority(job.id)) return null;
      const now = Date.now();
      const used = db.prepare("SELECT count(*) n FROM attempt WHERE event=?").get(job.id)
        ?.n as number;
      if (used >= limit || now >= job.created + 1800000) return null;
      const row = db
        .prepare("INSERT INTO attempt(event,run,started,state,reason) VALUES(?,?,?,'started',?)")
        .run(job.id, job.run, now, used ? "recovery" : "initial");
      if (row.changes !== 1) throw Error("attempt not recorded");
      return row.lastInsertRowid;
    });
  }
  function finish(id: number | bigint, state: string) {
    audit(() => {
      const row = db
        .prepare("UPDATE attempt SET state=?,finished=? WHERE id=? AND run=? AND state='started'")
        .run(state, Date.now(), id, job.run);
      if (row.changes !== 1) throw Error("attempt not closed");
    });
  }
  return { begin, finish };
}
export type Attempts = ReturnType<typeof attempts>;

export function localModel(audit: Attempts, job: Claim, options: Execution): FauxResponseFactory {
  return async ({ messages }) => {
    const attempt = audit.begin(2);
    const failed = () =>
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "local_failure" });
    if (attempt === null) return failed();
    const turn = messages.filter((m) => m.role === "user").length;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let state = "failed";
    try {
      const text = await Promise.race([
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => {
              state = "timeout";
              reject(Error("timeout"));
            },
            Math.min(options.timeoutMs ?? 10000, Math.max(0, job.created + 1800000 - Date.now())),
          );
        }),
        options.respond?.(job.input, turn) ?? Promise.resolve(`[local ${turn}] ${job.input}`),
      ]);
      if (typeof text !== "string" || !text.trim() || text.length > 32768) return failed();
      state = "returned";
      return fauxAssistantMessage(text);
    } catch {
      return failed();
    } finally {
      clearTimeout(timer);
      audit.finish(attempt, state);
    }
  };
}
