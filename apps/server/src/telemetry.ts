import { randomBytes, createHmac } from "node:crypto";
import { request } from "node:http";

type Send = (body: string, signal: AbortSignal) => Promise<boolean>;
export function loopback(port: number): Send {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("invalid collector");
  return (body, signal) =>
    new Promise((resolve) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/v1/traces",
          method: "POST",
          agent: false,
          signal,
          headers: { "content-type": "application/json" },
        },
        (res) => {
          let reply = "";
          res.on("error", () => resolve(false));
          res.on("data", (chunk: Buffer) => {
            if (reply.length + chunk.length > 1024) {
              resolve(false);
              res.destroy();
              return;
            }
            reply += chunk.toString();
          });
          res.on("end", () => {
            try {
              const json = JSON.parse(reply);
              resolve(
                res.statusCode === 200 &&
                  json?.constructor === Object &&
                  Object.keys(json).length === 0,
              );
            } catch {
              resolve(false);
            }
          });
        },
      );
      req.on("error", () => resolve(false));
      req.end(body);
    });
}

export function telemetry(send: Send, now = () => performance.now()) {
  const key = randomBytes(32);
  const queue: string[] = [];
  let open = false,
    busy = false,
    closed = false,
    dropped = 0;
  let current: AbortController | undefined;
  const limit = 3000;
  async function transmit(body: string) {
    const controller = new AbortController();
    current = controller;
    const start = now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(false);
        }, limit);
      });
      const ok = await Promise.race([timeout, send(body, controller.signal)]);
      const elapsed = now() - start;
      return ok && !controller.signal.aborted && elapsed >= 0 && elapsed < limit;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      controller.abort();
      current = undefined;
    }
  }
  async function drain() {
    if (busy || closed || open) return;
    busy = true;
    try {
      while (queue.length && !closed) {
        const batch = queue.shift();
        if (batch && !(await transmit(batch))) {
          open = true;
          dropped += queue.length + 1;
          queue.length = 0;
          break;
        }
      }
    } finally {
      busy = false;
    }
  }
  return {
    state: () => ({ open, dropped, busy }),
    close() {
      closed = true;
      current?.abort();
      queue.length = 0;
    },
    async probe() {
      if (!open || busy || closed) return false;
      busy = true;
      try {
        if ((await transmit('{"resourceSpans":[]}')) && !closed) {
          open = false;
          return true;
        }
        return false;
      } finally {
        busy = false;
      }
    },
    // Only closed categories and pseudonymous references reach the wire.
    record(scope: string, run: string, step: "run" | "audit", ok: boolean, ms: number) {
      if (closed || open || queue.length >= 32 || !Number.isFinite(ms) || ms < 0 || ms > 86400000) {
        dropped++;
        return;
      }
      const end = BigInt(Date.now()) * 1000000n;
      const alias = (value: string) =>
        createHmac("sha256", key).update(value).digest("hex").slice(0, 32);
      const span = {
        traceId: alias(`scope:${scope}`),
        spanId: randomBytes(8).toString("hex"),
        name: step === "run" ? "run" : "audit",
        kind: 1,
        startTimeUnixNano: String(end - BigInt(Math.round(ms * 1e6))),
        endTimeUnixNano: String(end),
        status: { code: ok ? 1 : 2 },
        attributes: [{ key: "run", value: { stringValue: alias(`run:${run}`) } }],
      };
      queue.push(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] }));
      if (!busy) queueMicrotask(drain);
    },
  };
}
