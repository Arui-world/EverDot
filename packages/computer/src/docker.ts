import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const cli = process.platform === "win32" ? "wsl.exe" : "docker";
const prefix =
  process.platform === "win32" ? ["--distribution", "Ubuntu-26.04", "--exec", "docker"] : [];
const file = "artifacts/p4/browser-seccomp.json";
const profile = "d9d6f3e4900862a88cef3f1621cae3159b3f0657b028bff96016df7d67139f42";
const template = "sha256:894c3375aeb9bb25aeae321e11cc2d1b35795cb4d94a4d2787e441aaa8c2a307";
const run = promisify(execFile);
async function docker(...args: string[]) {
  const result = await run(cli, [...prefix, ...args], {
    windowsHide: true,
    timeout: 20000,
    maxBuffer: 65536,
  });
  return result.stdout.trim();
}
const isolation = [
  "--network",
  "none",
  "--user",
  "10001:10001",
  "--read-only",
  "--security-opt",
  "no-new-privileges",
  "--cap-drop",
  "ALL",
  "--cpus",
  "1",
  "--memory",
  "2g",
  "--memory-swap",
  "2g",
  "--pids-limit",
  "256",
  "--tmpfs",
  "/tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777",
  "--init",
];
const sandbox = [
  "--entrypoint",
  "python",
  template,
  "-I",
  "-u",
  "-c",
  "import sys,base64,hashlib\nprint('ready')\nfor line in sys.stdin.buffer:\n print(hashlib.sha256(base64.b64decode(line.strip(),validate=True)).hexdigest())",
];
const browser = ["--security-opt", `seccomp=${file}`, template];
const label = "org.everdot.p4";
const idPattern = /^[a-f0-9]{64}$/;
function ensure(ok: unknown): asserts ok {
  if (!ok) throw Error("unverified Docker environment");
}
const scope = (root: string) => createHash("sha256").update(root).digest("hex");
async function members(root: string) {
  const list = await docker("ps", "-aq", "--no-trunc", "--filter", `label=${label}=${scope(root)}`);
  const ids = list ? list.split(/\s+/) : [];
  ensure(ids.every((id) => idPattern.test(id)));
  return ids;
}
async function remove(id: string, root: string) {
  ensure(idPattern.test(id));
  if (!(await members(root)).includes(id)) return;
  const name = await docker("inspect", "--format", "{{.Name}}", id);
  ensure(/^\/everdot-p4-(browser|task)-[0-9]$/.test(name));
  await docker("rm", "-f", id);
  ensure(!(await members(root)).includes(id));
}
// Only used while holding the original instance's host writer lock.
export async function isolatePrevious(root: string) {
  for (const id of await members(root)) await remove(id, root);
  ensure((await members(root)).length === 0);
}

async function verify(id: string, root: string, execution: string) {
  const info = JSON.parse(await docker("inspect", id))[0];
  const cfg = info.HostConfig;
  ensure(
    info.Id === id &&
      info.Image === template &&
      info.State.Running &&
      info.Config.User === "10001:10001" &&
      info.Config.Labels[label] === scope(root) &&
      info.Config.Labels["org.everdot.execution"] === execution &&
      cfg.NetworkMode === "none" &&
      cfg.ReadonlyRootfs &&
      cfg.PidsLimit === 256 &&
      cfg.NanoCpus === 1e9 &&
      cfg.Memory === 2147483648 &&
      cfg.MemorySwap === 2147483648 &&
      cfg.Init &&
      cfg.Tmpfs?.["/tmp"] === "rw,noexec,nosuid,nodev,size=256m,mode=1777" &&
      !cfg.Binds?.length &&
      !cfg.Devices?.length &&
      !Object.keys(cfg.PortBindings ?? {}).length &&
      cfg.RestartPolicy.Name === "no" &&
      !cfg.Privileged &&
      !cfg.CapAdd?.length &&
      cfg.CapDrop.includes("ALL") &&
      cfg.SecurityOpt.includes("no-new-privileges") &&
      info.Mounts.length === 0 &&
      Object.keys(info.NetworkSettings.Ports ?? {}).length === 0,
  );
}
function attach(id: string) {
  const child = spawn(cli, [...prefix, "start", "-ai", id], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]();
  let dead = false;
  child.on("exit", () => {
    dead = true;
  });
  child.on("error", () => {
    dead = true;
  });
  child.stdin.on("error", () => {
    dead = true;
  });
  async function next() {
    let timer: NodeJS.Timeout | undefined;
    try {
      const line = await Promise.race([
        lines.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error("container deadline")), 18000);
        }),
      ]);
      ensure(!line.done && !dead && line.value.length <= 3_000_000);
      return line.value;
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    next,
    send(data: string) {
      ensure(!dead && data.length <= 3_000_000 && !data.includes("\n"));
      child.stdin.write(`${data}\n`);
    },
    close() {
      dead = true;
      child.stdin.end();
      child.stdout.destroy();
    },
  };
}
export async function containers(root: string) {
  ensure(
    createHash("sha256")
      .update(readFileSync(resolve(file)))
      .digest("hex") === profile,
  );
  ensure((await members(root)).length === 0);
  const execution = randomUUID(),
    owned: string[] = [],
    channels: ReturnType<typeof attach>[] = [];
  let closed = false;
  async function close() {
    if (closed) return;
    for (const channel of channels) channel.close();
    for (const id of owned) await remove(id, root);
    ensure(!(await members(root)).length);
    closed = true;
  }
  // Reservation is the creation of a named pair. Docker's unique names
  // serialize competing processes, including starts interrupted before attach.
  try {
    for (let slot = 0; slot < 10; slot++) {
      const create = (role: string, command: string[]) =>
        docker(
          "create",
          "-i",
          "--pull=never",
          "--name",
          `everdot-p4-${role}-${slot}`,
          "--label",
          `${label}=${scope(root)}`,
          "--label",
          `org.everdot.execution=${execution}`,
          ...isolation,
          ...command,
        );
      const name = `everdot-p4-browser-${slot}`;
      if (await docker("ps", "-aq", "--filter", `name=^/${name}$`)) continue;
      const first = await create("browser", browser);
      ensure(idPattern.test(first));
      owned.push(first);
      const second = await create("task", sandbox);
      ensure(idPattern.test(second));
      owned.push(second);
      const b = attach(first),
        task = attach(second);
      channels.push(b, task);
      const [init, ready] = await Promise.all([b.next(), task.next()]);
      ensure(ready === "ready");
      await Promise.all(owned.map((id) => verify(id, root, execution)));
      const [kind, sid, frame] = JSON.parse(init);
      ensure(
        kind === "ready" && typeof sid === "string" && sid && typeof frame === "string" && frame,
      );
      return {
        execution,
        endpoint: first,
        sid: String(sid),
        frame: String(frame),
        close,
        send: (message: unknown) => b.send(JSON.stringify(message)),
        receive: async () => JSON.parse(await b.next()) as unknown,
        async digest(data: string) {
          task.send(data);
          return task.next();
        },
      };
    }
    throw Error("browser capacity exhausted");
  } catch {
    await close();
    throw Error("browser isolation unavailable");
  }
}
