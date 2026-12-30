// Executed only by the Windows lab with a frozen, synthetic tool inventory.
"use strict";
const { createInterface } = require("node:readline");
const { createHash } = require("node:crypto");
const { writeFileSync } = require("node:fs");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const tools = JSON.parse(process.argv[1]);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
let phase = "new";
input.on("line", (line) => {
  const { jsonrpc, id, method, params } = JSON.parse(line);
  if (jsonrpc !== "2.0") process.exit(2);
  let result;
  if (phase === "new" && method === "initialize") {
    phase = "starting";
    result = {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "everdot-stdio-lab", version: "1" },
      _meta: {
        pid: process.pid,
        node: process.version,
        cwd: digest(process.cwd()),
        program: digest(process.execArgv.at(-1)),
        flags: process.execArgv.slice(0, -1),
        manifest: digest(process.argv[1]),
        system: digest(process.env.SystemRoot),
        environment: Object.keys(process.env).sort(),
      },
    };
  } else if (phase === "starting" && method === "notifications/initialized" && id === undefined) {
    phase = "ready";
    return;
  } else if (phase === "ready" && method === "tools/list") {
    phase = "listed";
    result = { tools };
  } else if (phase === "listed" && method === "tools/call") {
    phase = "finished";
    const { name, arguments: args } = params;
    if (Object.keys(args).length !== 1 || typeof args.text !== "string") process.exit(3);
    if (name === "record") {
      // Exclusive receipt, independent of the client's observation of stdout.
      writeFileSync("effect.txt", digest(args.text), { flag: "wx" });
      if (args.text === "drop-response") process.exit(0);
    } else if (name !== "inspect") process.exit(4);
    result = { content: [{ type: "text", text: String(Buffer.byteLength(args.text)) }] };
  } else process.exit(5);
  process.stdout.write(`${JSON.stringify({ jsonrpc, id, result })}\n`);
});
