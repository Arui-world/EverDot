import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const run = (cmd, ...args) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trimEnd();
function digest(file) {
  if (!lstatSync(file).isFile()) throw Error("invalid file");
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
function outputs(dir) {
  if (!lstatSync(dir).isDirectory()) throw Error("invalid dist");
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    return e.isDirectory() ? outputs(path) : [path];
  });
}
function manifest() {
  if (process.platform !== "linux" || process.arch !== "x64" || !process.version.startsWith("v24."))
    throw Error();
  if (run("git", "--no-optional-locks", "status", "--porcelain", "-uall")) throw Error();
  const files = outputs("dist").sort();
  const expected = run("git", "ls-files", "--", "apps", "packages")
    .split("\n")
    .filter((x) => x.endsWith(".ts") && !x.endsWith(".d.ts"))
    .map((x) => `dist/${x.slice(0, -3)}.js`)
    .sort();
  if (!expected.length || JSON.stringify(expected) !== JSON.stringify(files)) throw Error();
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE check_fts USING fts5(content)");
  } finally {
    db.close();
  }
  const pi = JSON.parse(
    readFileSync("node_modules/@earendil-works/pi-durable/package.json", "utf8"),
  ).version;
  const image = readFileSync("packages/computer/src/docker.ts", "utf8").match(
    /const template = "(sha256:[a-f0-9]{64})"/,
  )?.[1];
  if (!image || pi !== "1.11.0") throw Error();
  return {
    revision: run("git", "rev-parse", "HEAD"),
    platform: "linux-x64",
    node: process.version,
    npm: run("npm", "--version"),
    sqlite: process.versions.sqlite,
    fts5: true,
    pi,
    browserImage: image,
    browserEnabled: false,
    schemas: { delivery: 7, browser: 8, memory: 9, collaboration: 10 },
    lock: digest("package-lock.json"),
    template: digest("infra/delivery.env.example"),
    artifacts: Object.fromEntries(files.map((x) => [x, digest(x)])),
  };
}
try {
  const actual = JSON.stringify(manifest());
  if (process.argv.length === 2) console.log(actual);
  else if (
    process.argv.length === 4 &&
    process.argv[2] === "--verify" &&
    readFileSync(process.argv[3], "utf8").trim() === actual
  )
    console.log("Release matches");
  else throw Error();
} catch {
  console.error("release_unverified");
  process.exitCode = 1;
}
