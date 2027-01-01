import type { Readable, Writable } from "node:stream";

import { createHash } from "node:crypto";
import { type DevicePermit, type DeviceTask, deviceTask } from "../../core/src/device.js";
import { checkedEffect, targetOf, type ApplicationRecord } from "../../runtime/src/device.js";
import { checkedCapture, type CaptureProof } from "../../evidence/src/device.js";
import { hash } from "../../evidence/src/vault.js";
import { type deviceGuard, isDeviceGuard } from "./device-guard.js";

// One exclusive peer for a read and at most one separately approved Type,
// or for one capture. DeviceTask never supplies commands, endpoints or env.
export type WindowsPeer = {
  input: Writable;
  output: Readable;
  close(): void;
};
type Json = Record<string, unknown>;
function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("invalid Windows-MCP message");
  return value as Json;
}
const protocol = "2025-06-18";
const maxFrame = 1024 * 1024;

function wire(peer: WindowsPeer, timeout: number) {
  let id = 0,
    closed = false,
    length = 0;
  const buffer = Buffer.alloc(maxFrame);
  let waiting:
    | { resolve: (result: Json) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
    | undefined;
  function close() {
    if (closed) return;
    closed = true;
    buffer.fill(0, 0, length);
    if (waiting) {
      clearTimeout(waiting.timer);
      waiting.reject(Error("Windows-MCP unavailable"));
      waiting = undefined;
    }
    peer.output.off("data", receive);
    peer.close();
  }
  function receive(data: Buffer) {
    if (closed) return;
    try {
      if (!waiting || !Buffer.isBuffer(data) || data.length + length > maxFrame) throw Error();
      data.copy(buffer, length);
      length += data.length;
      const end = data.indexOf(10);
      if (end === -1) return;
      // Only one outstanding request. No peer requests, progress or dynamic inventory.
      if (end !== data.length - 1) throw Error();
      const response = object(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))),
      );
      buffer.fill(0, 0, length);
      length = 0;
      if (
        response.jsonrpc !== "2.0" ||
        response.id !== id ||
        Object.keys(response).length !== 3 ||
        !Object.hasOwn(response, "result")
      )
        throw Error();
      const result = object(response.result);
      clearTimeout(waiting.timer);
      waiting.resolve(result);
      waiting = undefined;
    } catch {
      close();
    }
  }
  peer.output.on("data", receive);
  for (const stream of [peer.input, peer.output]) {
    stream.on("error", close);
    stream.once("close", close);
  }
  peer.output.once("end", close);
  function send(message: Json) {
    if (closed || !peer.input.writable || peer.input.writableNeedDrain)
      throw Error("Windows-MCP offline");
    const line = `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
    if (Buffer.byteLength(line) > maxFrame) throw Error("Windows-MCP request too large");
    peer.input.write(line);
  }
  function request(method: string, params: Json) {
    if (closed || waiting) throw Error("Windows-MCP unavailable");
    return new Promise<Json>((resolve, reject) => {
      waiting = { resolve, reject, timer: setTimeout(close, timeout) };
      try {
        send({ id: ++id, method, params });
      } catch {
        close();
      }
    });
  }
  return {
    close,
    connected: () =>
      !closed && peer.input.writable && !peer.input.writableNeedDrain && !peer.output.destroyed,
    async discover(version: string) {
      const hello = await request("initialize", {
        protocolVersion: protocol,
        capabilities: {},
        clientInfo: { name: "everdot-device", version: "1" },
      });
      const info = object(hello.serverInfo);
      if (
        hello.protocolVersion !== protocol ||
        info.name !== "windows-mcp" ||
        info.version !== version
      )
        throw Error("wrong Windows-MCP peer");
      object(object(hello.capabilities).tools);
      send({ method: "notifications/initialized", params: {} });
      const list = await request("tools/list", {});
      if (list.nextCursor !== undefined || !Array.isArray(list.tools) || list.tools.length > 64)
        throw Error("invalid Windows-MCP inventory");
      return list.tools.map(object);
    },
    call(name: "Type" | "Snapshot" | "Screenshot", args: Json) {
      // request writes synchronously, with no await, queue or retry before submission.
      return request("tools/call", { name, arguments: args });
    },
  };
}

type Action = DeviceTask["action"];
const names = { read: "Snapshot", write: "Type", capture: "Screenshot" } as const;
type Scope = { target: string; operation: string; digest: string } & (
  | { action: "read"; window: number }
  | { action: "write"; window: number; label: number }
  | { action: "capture"; region: [number, number, number, number] }
);
type Host = {
  // The host must attest isolation BEFORE submitting, independently of the server.
  // A label alone, a window title or post-capture cropping cannot establish scope.
  scope(p: DevicePermit): Scope | undefined;
  evidence(operation: string):
    | {
        record: ApplicationRecord;
        image?: { proof: CaptureProof; pngDigest: string; rgba: Uint8Array };
      }
    | undefined;
};
type Profile = {
  serverVersion: string;
  schemas: Partial<Record<Action, string>>;
  timeoutMs: number;
};
type Prepared = {
  guard: ReturnType<typeof deviceGuard>;
  binding: string;
  label: number;
  expires: number;
};
function binding(p: DevicePermit, window: number) {
  return JSON.stringify([
    p.owner,
    p.dot,
    p.session,
    p.authority,
    p.connection,
    p.task.device,
    p.task.pairing,
    targetOf(p),
    window,
  ]);
}
function parameters(p: DevicePermit, scope: Scope | undefined, prior?: Prepared) {
  const task = deviceTask(p.task);
  if (
    !scope ||
    scope.target !== targetOf(p) ||
    scope.operation !== p.operation ||
    scope.digest !== p.digest
  )
    return;
  if (
    task.action === "read" &&
    scope.action === "read" &&
    Number.isSafeInteger(scope.window) &&
    scope.window > 0
  ) {
    return {
      window: scope.window,
      use_vision: false,
      use_annotation: false,
      use_dom: false,
      use_ui_tree: true,
    };
  }
  if (
    task.action === "write" &&
    scope.action === "write" &&
    prior &&
    Date.now() < prior.expires &&
    prior.binding === binding(p, scope.window) &&
    prior.label === scope.label
  ) {
    return {
      label: scope.label,
      text: task.text,
      clear: true,
      caret_position: "idle",
      press_enter: false,
    };
  }
  if (task.action === "capture" && scope.action === "capture") {
    const region = [task.x, task.y, task.x + task.width, task.y + task.height];
    if (JSON.stringify(scope.region) === JSON.stringify(region))
      return { region, use_annotation: false };
  }
}

// Narrow 0.9.1 controlled-app profile. Match the sole named edit in the
// window tree, never a substring in metadata, diagnostics or another control.
function field(text: string, window: number | undefined, control: string, expected: string) {
  const parts = text.split(/\n *UI Tree:\n/);
  const [header, tree] = parts;
  const sections = header?.split("\nCaptured Window:\n");
  const table = sections?.[1]?.trim().split("\n");
  if (
    parts.length !== 2 ||
    !header?.startsWith("Cursor Position: ") ||
    sections?.length !== 2 ||
    table?.length !== 3 ||
    table[0]?.trim().split(/\s+/).at(-1) !== "Handle" ||
    !window ||
    table[2]?.trim().split(/\s+/).at(-1) !== String(window) ||
    !tree
  )
    throw Error("invalid snapshot");
  const lines = tree.split("\n");
  const row = lines.pop();
  if (
    !row ||
    lines.some((line) => !/^ *desktop$/.test(line) && !/^[ │]*[└├]── window "[^"]*"$/.test(line))
  )
    throw Error("invalid tree");
  const match =
    /^[ │]*[└├]── \[#(\d+)\] \(-?\d+,-?\d+\) edit "([a-zA-Z0-9_-]+)" {2}\[action: fill\] {2}(?:\[focused\] {2})?\[value:"([^"\\\r\n]+)"\]$/.exec(
      row,
    );
  if (
    !match ||
    !Number.isSafeInteger(Number(match[1])) ||
    match[2] !== control ||
    !match[3] ||
    hash(match[3]) !== expected
  )
    throw Error("unverified field");
  return Number(match[1]);
}

function effect(p: DevicePermit, result: Json, host: Host, window?: number) {
  const { content, isError } = result;
  if (
    (isError !== undefined && isError !== false) ||
    !Array.isArray(content) ||
    !content.length ||
    content.length > 2
  )
    throw Error("unknown effect");
  const evidence = host.evidence(p.operation);
  const digest = checkedEffect(p, evidence?.record);
  if (!digest || !evidence) throw Error("unknown effect");
  const blocks = content.map(object);
  if (p.task.action === "capture") {
    const images = blocks.filter((b) => b.type === "image");
    const image = images[0],
      verified = evidence.image;
    if (
      !verified ||
      images.length !== 1 ||
      !image ||
      image.mimeType !== "image/png" ||
      typeof image.data !== "string" ||
      blocks.some((b) => b !== image && (b.type !== "text" || typeof b.text !== "string"))
    )
      throw Error("invalid capture");
    const png = Buffer.from(image.data, "base64");
    // The independent verifier binds the exact encoded frame to the checked
    // raw pixels. Do not decode or expose server-supplied pixels here.
    if (
      !png.length ||
      png.toString("base64") !== image.data ||
      createHash("sha256").update(png).digest("hex") !== verified.pngDigest ||
      checkedCapture(p, verified.proof, verified.rgba).digest !== evidence.record.content
    )
      throw Error("invalid capture");
  } else {
    const block = blocks[0];
    if (
      blocks.length !== 1 ||
      block?.type !== "text" ||
      typeof block.text !== "string" ||
      !block.text
    )
      throw Error("unknown effect");
    if (p.task.action === "read")
      return { digest, label: field(block.text, window, p.task.control, evidence.record.content) };
  }
  return { digest };
}

// Only this module can issue a pending completion, after a synchronous send.
// A generic async input callback remains invalid at the device guard.
class Submitted {
  readonly #completion: Promise<string>;
  constructor(completion: Promise<string>) {
    this.#completion = completion;
  }
  get completion() {
    return this.#completion;
  }
}
export type WindowsSubmission = Submitted;

// Only an isolated host can supply these pins and streams. The main service has
// no native launcher or automatic capability registration.
export async function connectWindowsMcp(peer: WindowsPeer, profile: Profile, host: Host) {
  const { serverVersion, timeoutMs } = profile;
  const pins = { ...profile.schemas };
  if (!serverVersion || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000) {
    peer.close();
    throw Error("invalid Windows-MCP profile");
  }
  const io = wire(peer, timeoutMs);
  const supported = new Set<Action>();
  try {
    const tools = await io.discover(serverVersion);
    const seen = new Set<string>();
    for (const tool of tools) {
      if (typeof tool.name !== "string" || seen.has(tool.name)) throw Error();
      seen.add(tool.name);
    }
    for (const action of Object.keys(names) as Action[]) {
      const pin = pins[action];
      if (pin === undefined) continue;
      const tool = tools.find((t) => t.name === names[action]);
      if (
        !tool ||
        object(tool.inputSchema).type !== "object" ||
        hash(JSON.stringify(tool.inputSchema)) !== pin
      )
        throw Error();
      supported.add(action);
    }
    if (!supported.size || (supported.has("write") && !supported.has("read")) || !io.connected())
      throw Error();
  } catch {
    io.close();
    throw Error("Windows-MCP negotiation failed");
  }
  let busy = false;
  let prepared: Prepared | undefined;
  function ready(action: Action, snapshot?: Prepared) {
    return (
      io.connected() &&
      supported.has(action) &&
      (snapshot ? action === "write" && Date.now() < snapshot.expires : action !== "write")
    );
  }
  return {
    close: io.close,
    supports: (action: Action) => !busy && ready(action, prepared),
    async execute(guard: ReturnType<typeof deviceGuard>, input: DevicePermit) {
      if (busy) return false;
      busy = true;
      const prior = prepared;
      prepared = undefined;
      try {
        if (!isDeviceGuard(guard) || (prior && prior.guard !== guard)) return false;
        const p = structuredClone(input);
        Object.freeze(p.task);
        Object.freeze(p);
        if (!ready(p.task.action, prior)) return false;
        const initial = parameters(p, host.scope(p), prior);
        if (!initial) return false;
        let label: number | undefined;
        const ok = await guard.use(
          p,
          (permit) => {
            if (!io.connected() || Date.now() >= Math.min(permit.deadline, permit.task.expires))
              throw Error("lost Windows-MCP scope");
            const response = io.call(names[permit.task.action], initial);
            return new Submitted(
              response.then((reply) => {
                const result = effect(permit, reply, host, initial.window);
                label = result.label;
                return result.digest;
              }),
            );
          },
          (permit) =>
            JSON.stringify(initial) ===
            JSON.stringify(parameters(permit, host.scope(permit), prior)),
        );
        // A successful, separately authorized read primes this process only.
        // No implicit observation or fallback coordinates for a write permit.
        if (
          ok &&
          label !== undefined &&
          initial.window !== undefined &&
          supported.has("write") &&
          io.connected()
        )
          prepared = { guard, binding: binding(p, initial.window), label, expires: p.task.expires };
        return ok;
      } catch {
        // A failed exchange never implies absence. Keep the original action
        // unresolved and do not expose peer output to logs or another task.
        return false;
      } finally {
        busy = false;
        if (!prepared) io.close();
      }
    },
  };
}
