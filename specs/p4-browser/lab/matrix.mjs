import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { openBrowserControl } from "../../../dist/apps/server/src/control.js";
import { keys, token } from "../../../tests/app/private.mjs";
import { command } from "../../../dist/packages/worker/src/goals.js";
const cases = [
  ["approved", 5],
  ["after_alias", 5],
  ["held", 10],
  ["claim_pending", 5],
  ["claimed", 5],
  ["claimed", 10],
  ["station_commit", 10],
  ["station_commit", 10, true],
  ["synced_download", 10],
  ["synced_capture", 10],
  ["before_visible", 10],
  ["after_visible", 10],
];
const sample = process.argv.includes("--sample");
const interleave = process.argv.includes("--interleave");
const jobs = interleave
  ? cases
      .slice(0, 8)
      .flatMap(([point, , refuse], i) =>
        ["pause", "withdraw"].map((mode) => ({ point, refuse, run: [i, mode], mode })),
      )
  : cases.flatMap(([point, n, refuse], i) =>
      Array.from({ length: sample ? 1 : n }, (_, j) => ({ point, refuse, run: [i, j] })),
    );
let failures = 0;
async function instance({ point, refuse, run, mode }) {
  const dir = mkdtempSync(join(tmpdir(), "everdot-kill-"));
  const config = {
    dir,
    keys: keys(),
    token: token(),
    principal: "user",
    dot: "dot",
    chat: "private",
  };
  async function child(barrier) {
    const p = fork(new URL("./crash-worker.mjs", import.meta.url), [], {
      execArgv: ["--import", new URL("./mock.mjs", import.meta.url).href],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const exit = once(p, "exit");
    const timeout = setTimeout(() => p.kill("SIGKILL"), 90000);
    let reply;
    p.once("message", (m) => {
      reply = m;
      if (barrier && m.name === point) p.kill("SIGKILL");
    });
    p.send({ config, point: barrier ? point : null, refuse });
    const [code, signal] = await exit;
    clearTimeout(timeout);
    if (barrier) {
      assert.equal(reply?.name, point);
      assert.equal(signal, "SIGKILL");
    } else {
      assert.equal(code, 0);
      assert.ok(reply);
    }
    return reply;
  }
  const count = () => {
    const station = new DatabaseSync(join(dir, "activity.db"), { readOnly: true });
    const control = new DatabaseSync(join(dir, "control.db"));
    const path = join(dir, "counts");
    const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
    const n = (name) => lines.filter((x) => x === name).length;
    try {
      return {
        button: n("button"),
        released: n("released"),
        accepted: n("accepted"),
        writes: station.prepare("SELECT count(*) n FROM registration").get().n,
        terminal: station.prepare("SELECT count(*) n FROM terminal").get().n,
        visible: control.prepare("SELECT count(*) n FROM visible").get().n,
        lookup: control.prepare("SELECT count(*) n FROM audit WHERE kind='query_activity'").get().n,
        claim: control.prepare("SELECT count(*) n FROM browser_claim").get().n,
        task: control.prepare("SELECT task FROM intent").get()?.task,
        effect: control.prepare("SELECT status FROM effect").get()?.status,
        objects: control
          .prepare("SELECT id FROM browser_object ORDER BY rowid")
          .all()
          .map((o) => o.id),
      };
    } finally {
      control.close();
      station.close();
    }
  };
  try {
    await child(true);
    const before = count();
    const store = openBrowserControl(config);
    try {
      store.db.exec("UPDATE inbox SET expires=0");
      if (mode === "withdraw") store.db.exec("UPDATE binding SET enabled=0");
      if (mode === "pause") {
        for (const action of ["pause", "resume"]) {
          const { id, revision } = store.db.prepare("SELECT id,revision FROM goal").get();
          assert.equal(command(store, { action, key: action, revision }, id).status, 202);
        }
      }
    } finally {
      store.db.close();
    }
    const winners = await Promise.all([child(false), child(false)]);
    const after = count();
    const post = ["claimed", "station_commit"].includes(point);
    const write = !!before.task;
    assert.equal(before.claim, Number(post));
    assert.equal(before.visible, Number(point === "after_visible"));
    assert.equal(before.terminal, Number(point === "station_commit"));
    assert.equal(before.button, Number(post || point === "held" || point === "claim_pending"));
    assert.equal(after.task, before.task);
    const revoked = mode === "withdraw";
    assert.equal(after.button, before.button + Number(write && !post && !revoked));
    assert.equal(after.released, revoked ? before.released : Number(write && point !== "claimed"));
    assert.equal(after.accepted, after.released);
    assert.equal(after.terminal, after.accepted);
    assert.equal(after.writes, refuse ? 0 : after.terminal);
    assert.equal(after.claim, revoked ? before.claim : Number(write));
    assert.equal(after.visible, Number(!revoked && !refuse && point !== "claimed"));
    assert.equal(
      after.effect,
      !write
        ? undefined
        : revoked && !post
          ? "closed"
          : point === "claimed"
            ? "unknown"
            : refuse
              ? "not_applied"
              : "confirmed",
    );
    assert.equal(after.lookup > 0, post);
    assert.equal(
      winners.filter((x) => x.job).length,
      Number(!revoked && !point.includes("visible") && point !== "claimed" && !refuse),
    );
    assert.ok(before.objects.every((id, i) => after.objects[i] === id));
    if (after.visible) assert.equal(after.objects.length, write ? 4 : 2);
    console.log(
      JSON.stringify({
        point,
        run,
        refuse,
        counts: [before, after].map(({ objects, task, ...x }) => ({
          ...x,
          objects: objects.length,
        })),
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
async function worker() {
  while (jobs.length) {
    const next = jobs.shift();
    try {
      await instance(next);
    } catch (e) {
      console.error(next, e);
      failures++;
    }
  }
}
await Promise.all(Array.from({ length: sample ? 2 : 3 }, worker));
console.log({ sample, interleave, failures });
if (failures) process.exitCode = 1;
