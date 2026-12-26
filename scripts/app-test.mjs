import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { run } from "node:test";

const root = resolve("tests/app");
const files = readdirSync(root)
  .filter((name) => name.endsWith(".test.mjs"))
  .map((name) => resolve(root, name));
if (!files.length) throw Error("No application test files");
const pending = new Set(files);
let count = 0;
for await (const { type, data } of run({ files, concurrency: 1 })) {
  if (type === "test:fail" || data.skip !== undefined || data.todo !== undefined) {
    process.exitCode = 1;
    console.error("Failed or skipped", data.name, data.details?.error ?? "");
  } else if (
    type === "test:pass" &&
    data.details?.type === "test" &&
    /^AC\d+\.\d+ /.test(data.name) &&
    data.file
  ) {
    pending.delete(resolve(data.file));
    count++;
    console.log("PASS", data.name);
  }
}
if (pending.size) throw Error(`No passing AC tests in: ${[...pending].join(", ")}`);
console.log("Application tests passed:", count);
