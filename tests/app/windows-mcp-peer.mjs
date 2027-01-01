import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
const [dir, fault] = process.argv.slice(2);
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let ready = false;
let snapshotReady = false;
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
    if (name === "Type" && !snapshotReady) {
      reply({ isError: true, content: [{ type: "text", text: "Please call Snapshot first." }] });
      continue;
    }
    if (name === "Snapshot") snapshotReady = true;
    const field = '    └── [#7] (10,20) edit "field"  [action: fill]  [value:"sample"]';
    const tree = [
      "Cursor Position: (1,2)",
      "",
      "Captured Window:",
      "Name       Process    PID    Status    Left    Top    Width    Height    Visible    Owner    Handle",
      "---------  ---------  -----  --------  ------  -----  -------  --------  ---------  -------  --------",
      "Synthetic  app.exe    321    Normal    0       0      800      600       100%                501",
      "",
      "UI Tree:",
      "desktop",
      '└── window "Synthetic"',
      field,
    ].join("\n");
    const text =
      {
        duplicateField: `${tree}\n${field}`,
        indent: tree.replace("UI Tree:\ndesktop", "    UI Tree:\n    desktop"),
        neighbor: tree.replace('"field"', '"other"'),
        wrongValue: tree.replace('"sample"', '"different"'),
        wrongHandle: tree.replace("501", "502"),
        noField: "sample",
        unscoped: tree.replace("Captured Window:", "Focused Window:"),
      }[fault] ?? tree;
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    if (fault !== "no-proof" || name === "Snapshot") {
      // Cross the separate synthetic application boundary before returning a
      // tool result. The peer never receives the ledger or the approved key.
      const applied = once(process, "message");
      process.send({ name, args });
      await applied;
    }
    if (name === "Snapshot") {
      reply({ content: [{ type: "text", text }] });
      continue;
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
    } else reply({ content: [{ type: "text", text: "typed" }] });
  } else break;
}
