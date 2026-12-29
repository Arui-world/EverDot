import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { preview } from "../../../dist/packages/browser/src/adapter.js";
import {
  station,
  initializeStation,
  formBody,
} from "../../../dist/packages/browser/src/station.js";
import { parseBrowserGoal, plan } from "../../../dist/packages/core/src/browser.js";
import { hash } from "../../../dist/packages/evidence/src/vault.js";

test("AC01.1–3 real isolated actor and unique outlet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "everdot-browser-"));
  const file = join(dir, "station.db");
  initializeStation(file);
  const site = station(file),
    c = site.conditions("garden");
  const goal = parseBrowserGoal(
    JSON.stringify({
      key: "sample",
      result: "browser_register",
      objective: "合成报名",
      activityId: "garden",
      alias: "guest",
      slot: "am",
      intervalMs: 1000,
    }),
  );
  const ctx = await preview(dir, site, goal, 2, c);
  const commands = [],
    held = [],
    sent = [];
  let permit;
  const gate = {
    begin(a) {
      commands.push(a.step);
      return { generation: 1, expires: a.expires };
    },
    admit(_a, send) {
      send();
    },
    held(a) {
      held.push(a.step);
    },
    consume(a) {
      sent.push(a.step);
      if (a.step === "submit") {
        permit = {
          key: randomUUID(),
          site: c.site,
          attempt: a.id,
          intent: randomUUID(),
          conditions: hash(JSON.stringify(c)),
          version: 1,
          activity: "garden",
          subject: "guest-a",
          body: formBody(goal),
          dot: "sample",
        };
        return permit;
      }
    },
  };
  try {
    await assert.rejects(ctx.perform("submit", gate));
    for (const step of plan(goal, 2)) {
      const result = await ctx.perform(step, gate);
      if (step === "capture" || step === "download") assert.ok(result.data.length > 0);
    }
    await assert.rejects(ctx.perform("submit", gate));
    assert.deepEqual(commands, plan(goal, 2));
    assert.deepEqual(held, ["list", "detail", "download", "submit"]);
    assert.deepEqual(sent, held);
    assert.equal(site.lookup(permit).state, "confirmed");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      for (const name of ["registration", "terminal"])
        assert.equal(db.prepare("SELECT count(*) n FROM " + name).get().n, 1);
    } finally {
      db.close();
    }
  } finally {
    await ctx.close();
    site.close();
    rmSync(dir, { recursive: true });
  }
});
