import { test } from "node:test";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { initializeStation, station } from "../../../dist/packages/browser/src/station.js";
import { preview } from "../../../dist/packages/browser/src/adapter.js";
import { parseBrowserGoal } from "../../../dist/packages/core/src/browser.js";
import { isolatePrevious } from "../../../dist/packages/computer/src/docker.js";

test("AC03.2 two independent contexts and one withdrawn generation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "everdot-context-"));
  const file = join(dir, "fixture.db");
  initializeStation(file);
  const site = station(file);
  const spec = parseBrowserGoal(
    JSON.stringify({
      key: "read",
      objective: "sample",
      result: "browser_read",
      activityId: "garden",
    }),
  );
  const start = (scope) => preview(scope, site, spec, 1, site.conditions("garden"));
  const accepted = [],
    admitted = [];
  const listener = ({ request }) => accepted.push(request.url);
  const events = channel("http.server.request.start");
  events.subscribe(listener);
  const gate = {
    begin(a) {
      return { generation: 1, expires: a.expires };
    },
    admit(_a, send) {
      send();
    },
    held() {},
    consume(a) {
      admitted.push(a);
    },
  };
  let first, other, next;
  try {
    first = await start(dir);
    await assert.rejects(start(dir));
    other = await start(dir + "-peer");
    await first.perform("list", gate);
    await other.perform("list", gate);
    assert.notEqual(admitted[0].context, admitted[1].context);
    assert.notEqual(admitted[0].execution, admitted[1].execution);
    await first.perform("read-list", gate);
    await assert.rejects(
      first.perform("detail", {
        ...gate,
        consume(a) {
          assert.equal(a.execution, admitted[0].execution);
          throw Error("withdrawn before consumption");
        },
      }),
    );
    assert.equal(accepted.length, 2);
    await isolatePrevious(dir);
    next = await start(dir);
    await assert.rejects(first.perform("detail", gate));
    await next.perform("list", gate);
    assert.notEqual(admitted[0].execution, admitted[2].execution);
    assert.notEqual(admitted[0].context, admitted[2].context);
    await other.perform("read-list", gate);
    await other.perform("detail", gate);
    assert.equal(admitted.length, 4);
    assert.equal(admitted[3].execution, admitted[1].execution);
    assert.deepEqual(accepted, ["/garden/list", "/garden/list", "/garden/list", "/garden/detail"]);
  } finally {
    events.unsubscribe(listener);
    await next?.close();
    await first?.close();
    await other?.close();
    site.close();
    rmSync(dir, { recursive: true });
  }
});
