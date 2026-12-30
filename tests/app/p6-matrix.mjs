import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { keys, token } from "./private.mjs";
import { openTeam } from "../../dist/apps/server/src/team.js";

export async function killAt(point) {
  const config = { dir: mkdtempSync(join(tmpdir(), "everdot-p6-")), token: token(), keys: keys() };
  const team = openTeam(config, true);
  const issue = (data) =>
    team.change({ ...data, key: randomUUID(), version: team.read().version }).id;
  const room = issue({ action: "createGroup", name: "test" });
  for (let i = 0; i < 2; i++) {
    const dot = issue({ action: "createDot", name: "dot", role: "check" });
    issue({ action: "join", dot, id: room });
  }
  team.db.close();
  const child = fork(new URL("./p6-crash-child.mjs", import.meta.url), [], { execArgv: [] });
  const exit = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
  try {
    const wait = once(child, "message");
    child.send({ config, point });
    const [marker] = await Promise.race([wait, exit]);
    assert.equal(marker, point);
    child.kill("SIGKILL");
    const [, signal] = await exit;
    assert.equal(signal, "SIGKILL");
    const { db, work } = openTeam(config);
    try {
      const row = db.prepare("SELECT * FROM work").get();
      if (point === "assign") {
        assert.equal(row.state, "offered");
        work.change({ key: randomUUID(), goal: row.id, version: row.revision, action: "accept" });
      }
      if (point === "claim") {
        assert.equal(row.state, "running");
        assert.equal(await work.run(), false);
        db.exec("UPDATE work SET lease=0");
      }
      await work.run();
      await work.dispatch();
      await work.dispatch();
      const after = db.prepare("SELECT * FROM work").get();
      const n = db.prepare("SELECT count(*) n FROM sample_receipt").get().n;
      assert.equal(n, point === "receipt" ? 1 : 0);
      assert.equal(
        after.state,
        point === "receipt" ? "done" : point === "reserve" ? "unknown" : "answered",
      );
      assert.equal(db.prepare("SELECT count(*) n FROM request WHERE status='settled'").get().n, 1);
    } finally {
      db.close();
    }
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await exit;
    rmSync(config.dir, { recursive: true, force: true });
  }
}
