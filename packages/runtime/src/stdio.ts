import childProcess from "node:child_process";
import { pin } from "./windows-peer.js";

// Serialized as a closed program. Only built-ins and the frozen inventory are available.
function peer() {
  const input = require("node:readline").createInterface({ input: process.stdin });
  const tools = JSON.parse(process.argv[1] ?? "");
  function report() {
    const modules = (process.report.getReport() as { sharedObjects: string[] }).sharedObjects;
    return [
      process.pid,
      process.version,
      process.cwd(),
      process.execPath,
      process.execArgv,
      process.argv.slice(1),
      Object.entries(process.env).sort(),
      modules.map((x) => x.toLowerCase()).sort(),
    ];
  }
  process.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/everdot/identity", params: report() }) +
      "\n",
  );
  input.on("line", (line: string) => {
    const { id, method, params } = JSON.parse(line);
    if (method === "notifications/initialized") return;
    let result: object;
    if (method === "initialize")
      result = {
        protocolVersion: "2025-06-18",
        serverInfo: { name: "everdot-local-sample", version: "1" },
        capabilities: { tools: {} },
      };
    else if (method === "tools/list") result = { tools };
    else if (method === "tools/call") {
      const {
        name,
        arguments: { text },
      } = params;
      if (typeof text !== "string" || (name !== "inspect" && name !== "record")) throw Error();
      result = {
        content: [
          { type: "text", text: name === "record" ? text : String(Buffer.byteLength(text)) },
        ],
      };
    } else throw Error();
    const identity = report();
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, result: { ...result, _meta: { identity } } })}\n`,
    );
  });
}
const script = `(${peer.toString()})()`;
type Call = { name: "inspect" | "record"; text: string };
export type Guard = (send?: () => void) => void;
export function stdioTarget(dir: string, inventory: string) {
  const pinned = pin(dir, script, inventory);
  try {
    return pinned.target;
  } finally {
    pinned.release();
  }
}
function verify(ok: unknown): asserts ok {
  if (!ok) throw Error("stdio identity or response changed");
}

export async function stdio(
  dir: string,
  inventory: string,
  target: string,
  guard: Guard,
  authorize?: (manifest: string) => Call,
  execute?: (call: Call) => string,
) {
  guard();
  const pinned = pin(dir, script, inventory);
  try {
    verify(pinned.target === target && process.env.NODE_V8_COVERAGE === undefined);
    pinned.stage();
    const { cwd, exe, args, env, modules } = pinned;
    const start = () =>
      childProcess.spawn(exe, args, {
        cwd,
        env,
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "pipe", "ignore"] as const,
      });
    let child: ReturnType<typeof start> | undefined;
    let closed: Promise<void> | undefined;
    try {
      guard(() => {
        const proc = start();
        child = proc;
        closed = new Promise<void>((resolve) => proc.once("close", () => resolve()));
        proc.on("error", () => proc.kill());
        proc.stdin.on("error", () => proc.kill());
      });
      const proc = child;
      verify(proc?.pid);
      pinned.checkImage(proc.pid);
      const identity = JSON.stringify([
        proc.pid,
        process.version,
        cwd,
        exe,
        args.slice(0, -1),
        args.slice(-1),
        Object.entries(env).sort(),
        [exe, ...modules].map((x) => x.toLowerCase()).sort(),
      ]);
      const stream = proc.stdout[Symbol.asyncIterator]();
      let id = 0;
      async function read() {
        const timeout = setTimeout(() => proc?.kill(), 5000);
        try {
          let raw = "";
          for (;;) {
            const part = await stream.next();
            verify(!part.done);
            raw += part.value;
            verify(raw.length <= 65536);
            if (raw.includes("\n")) break;
          }
          return JSON.parse(raw);
        } finally {
          clearTimeout(timeout);
        }
      }
      async function rpc(method: string, params: unknown) {
        const notify = method === "notifications/initialized";
        const frame = `${JSON.stringify({ jsonrpc: "2.0", id: notify ? undefined : ++id, method, params })}\n`;
        guard(() => {
          proc?.stdin.write(frame);
        });
        if (notify) return;
        const message = await read();
        verify(
          message.id === id &&
            message.jsonrpc === "2.0" &&
            JSON.stringify(message.result?._meta?.identity) === identity,
        );
        return message.result;
      }
      proc.stdout.setEncoding("utf8");
      const ready = await read();
      verify(
        ready.jsonrpc === "2.0" &&
          ready.method === "notifications/everdot/identity" &&
          JSON.stringify(ready.params) === identity,
      );
      const hello = await rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "everdot", version: "1" },
      });
      verify(
        hello.protocolVersion === "2025-06-18" &&
          hello.serverInfo?.name === "everdot-local-sample" &&
          hello.serverInfo.version === "1",
      );
      await rpc("notifications/initialized", {});
      const list = await rpc("tools/list", {});
      verify(JSON.stringify(list.tools) === inventory);
      if (!authorize) return inventory;
      const call = authorize(inventory);
      const reply = await rpc("tools/call", { name: call.name, arguments: { text: call.text } });
      const expected = call.name === "inspect" ? String(Buffer.byteLength(call.text)) : call.text;
      verify(execute && reply.content?.[0]?.text === expected);
      return execute(call);
    } finally {
      child?.kill();
      await closed;
    }
  } finally {
    pinned.release();
  }
}
