import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
const [dir, fault] = process.argv.slice(2);
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let ready = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => write({ jsonrpc: "2.0", id, result });
  if (method === "initialize") {
    if (params.protocolVersion !== "2025-06-18") break;
    reply({
      protocolVersion: params.protocolVersion,
      serverInfo: { name: fault === "peer" ? "other" : "windows-mcp", version: "0.9.1" },
      capabilities: { tools: {} },
    });
  } else if (method === "notifications/initialized" && id === undefined) ready = true;
  else if (method === "tools/list" && ready) {
    const tools = ["Type", "Snapshot", "Screenshot", "Click", "PowerShell"].map((name) => ({
      name,
      inputSchema: {
        type: "object",
        properties: {
          [name === "Type" ? "text" : name === "Snapshot" ? "window" : "region"]: {
            type: name === "Type" ? "string" : name === "Snapshot" ? "integer" : "array",
          },
        },
      },
    }));
    if (fault === "schema") tools[0].inputSchema.properties.text.type = "number";
    if (fault === "duplicate") tools.push(tools[0]);
    reply({ tools });
  } else if (method === "tools/call" && ready) {
    const { name, arguments: args } = params;
    appendFileSync(join(dir, "calls"), `${JSON.stringify(params)}\n`);
    const text = name === "Snapshot" ? "sample" : args.text;
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    if (fault !== "no-proof") {
      // Cross the separate synthetic application boundary before returning a
      // tool result. The peer never receives the ledger or the approved key.
      const applied = once(process, "message");
      process.send({ name, args });
      await applied;
    }
    if (fault === "disconnect") process.exit(0);
    if (fault === "timeout") continue;
    if (fault === "wrong-id") {
      write({ id: id + 1, jsonrpc: "2.0", result: { content: [{ type: "text", text: "typed" }] } });
      continue;
    }
    if (fault === "oversize") {
      process.stdout.write(`${"x".repeat(1048577)}\n`);
      continue;
    }
    if (fault === "error") {
      reply({ isError: true, content: [{ type: "text", text: "private diagnostic" }] });
      continue;
    }
    if (name === "Screenshot") {
      reply({
        content: [
          { type: "image", mimeType: "image/png", data: fault === "wrong-image" ? "AAAA" : png },
        ],
      });
    } else reply({ content: [{ type: "text", text: name === "Type" ? "typed" : text }] });
  } else break;
}
