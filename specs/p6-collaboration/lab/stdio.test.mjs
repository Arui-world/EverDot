import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inventory } from "../../../dist/packages/runtime/src/team-mcp.js";

test("AC06 V3 Windows STDIO launch, replacement, reconnect and lost receipt", () => {
  assert.equal(process.platform, "win32", "requires Windows and local NTFS");
  const script = fileURLToPath(new URL("./stdio.ps1", import.meta.url));
  const run = spawnSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-File", script], {
    windowsHide: true,
    timeout: 90000,
    encoding: "utf8",
    input: JSON.stringify({
      inventory,
      version: process.version,
      program: createHash("sha256")
        .update(readFileSync(new URL("./stdio-peer.cjs", import.meta.url)))
        .digest("hex"),
      binary: createHash("sha256").update(readFileSync(process.execPath)).digest("hex"),
    }),
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.deepEqual(result, {
    denied: 1,
    changed: 6,
    locked: 4,
    writeDenied: 3,
    revoked: 1,
    processes: 8,
    discoveries: 8,
    invalidCalls: 2,
    approvedCalls: 3,
    confirmed: 2,
    unknown: 1,
    retries: 0,
  });
  console.log(result);
});
