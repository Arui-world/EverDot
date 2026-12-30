import { stdio, stdioTarget, type Guard } from "./stdio.js";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { hash } from "../../evidence/src/vault.js";

export type Transport = "http" | "sse" | "stdio";
const tools = ["inspect", "record"].map((name) => ({
  name,
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: name === "inspect" },
}));
export const inventory = JSON.stringify(tools);
const host = "127.0.0.1",
  port = 39471;
export function target(transport: Transport, dir?: string) {
  if (transport === "stdio" && dir) return stdioTarget(dir, inventory);
  if (transport !== "http" && transport !== "sse") throw Error("no immutable executable handle");
  return JSON.stringify({
    service: "everdot-local-sample",
    version: 1,
    transport,
    url: `http://${host}:${port}/mcp`,
    identity: "exclusive loopback socket pair",
    credentials: [],
    protocol: "2025-06-18",
    implementation: hash(sample.toString()),
  });
}
type Call = { name: "inspect" | "record"; text: string };
// A controlled loopback peer. No external targets, files, shell or user-defined commands.
function sample(method: string, params: unknown, execute: (call: Call) => string) {
  if (method === "initialize")
    return {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "everdot-local-sample", version: "1" },
    };
  if (method === "tools/list") return { tools };
  if (method !== "tools/call") throw Error();
  const { name, arguments: args } = params as { name: Call["name"]; arguments: { text: string } };
  if (
    (name !== "inspect" && name !== "record") ||
    typeof args.text !== "string" ||
    Object.keys(args).length !== 1
  )
    throw Error();
  return { content: [{ type: "text", text: execute({ name, text: args.text }) }] };
}
// Each connection is paired with the accepted server socket before sending bytes.
// The server runs the same in-memory implementation that the consent identifies.
export async function exchange(
  transport: Transport,
  approvedTarget: string,
  check: Guard,
  authorize?: (manifest: string) => Call,
  execute?: (call: Call) => string,
  dir?: string,
) {
  if (transport === "stdio" && dir)
    return stdio(dir, inventory, approvedTarget, check, authorize, execute);
  if (target(transport) !== approvedTarget) throw Error("target changed");
  check();
  const sockets = new Set<Socket>();
  const verified = new WeakSet<Socket>();
  let invoked = false;
  const server = createServer((req, res) => {
    if (!verified.has(req.socket) || req.url !== "/mcp" || req.method !== "POST") {
      res.destroy();
      return;
    }
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      try {
        const { method, id, params } = JSON.parse(raw);
        if (method === "notifications/initialized") {
          res.writeHead(202).end();
          return;
        }
        const result = sample(method, params, (call) => {
          if (invoked || !execute || !authorize) throw Error();
          invoked = true;
          return execute(call);
        });
        const data = JSON.stringify({ jsonrpc: "2.0", id, result });
        res.setHeader(
          "Content-Type",
          transport === "sse" ? "text/event-stream" : "application/json",
        );
        res.end(transport === "sse" ? `data: ${data}\n\n` : data);
      } catch {
        res.destroy();
      }
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
  });
  server.listen({ host, port, exclusive: true });
  let seq = 0;
  async function rpc(method: string, params: unknown) {
    check();
    const socket = connect({ host, port });
    socket.setTimeout(4000, () => socket.destroy());
    try {
      await once(socket, "connect");
      const peer = [...sockets].find(
        (s) =>
          s.remotePort === socket.localPort &&
          s.remoteAddress === host &&
          s.localPort === port &&
          !s.destroyed,
      );
      if (!peer || socket.remoteAddress !== host || socket.remotePort !== port)
        throw Error("identity mismatch");
      verified.add(peer);
      check();
      const id = ++seq;
      const result = await new Promise<string>((resolve, reject) => {
        const req = request(
          {
            host,
            port,
            method: "POST",
            path: "/mcp",
            createConnection: () => socket,
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              "MCP-Protocol-Version": "2025-06-18",
            },
          },
          (response) => {
            let data = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => {
              data += chunk;
            });
            response.on("error", reject);
            response.on("end", () => {
              if (response.statusCode === 202 && method === "notifications/initialized")
                return resolve("");
              if (response.statusCode !== 200) return reject(Error());
              resolve(transport === "sse" ? data.replace(/^data: /, "") : data);
            });
          },
        );
        req.on("error", reject);
        req.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: method === "notifications/initialized" ? undefined : id,
            method,
            params,
          }),
        );
      });
      if (!result && method === "notifications/initialized") return;
      const out = JSON.parse(result);
      if (out.id !== id || out.jsonrpc !== "2.0") throw Error();
      return out.result;
    } finally {
      socket.destroy();
    }
  }
  try {
    await once(server, "listening");
    const hello = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "everdot", version: "1" },
    });
    if (
      hello.protocolVersion !== "2025-06-18" ||
      hello.serverInfo.name !== "everdot-local-sample" ||
      hello.serverInfo.version !== "1"
    )
      throw Error();
    await rpc("notifications/initialized", {});
    const manifest = JSON.stringify((await rpc("tools/list", {})).tools);
    if (manifest !== inventory) throw Error("manifest changed");
    if (!authorize) return manifest;
    const call = authorize(manifest);
    const response = await rpc("tools/call", { name: call.name, arguments: { text: call.text } });
    if (!invoked || typeof response.content[0]?.text !== "string") throw Error();
    return response.content[0].text as string;
  } finally {
    for (const s of sockets) s.destroy();
    server.close();
  }
}
