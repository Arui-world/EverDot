import test from "node:test";
import assert from "node:assert/strict";
import { proposal, token } from "./private.mjs";
import { request } from "./fixture.mjs";
import { createApi } from "../../dist/apps/server/src/api.js";
test("AC03.2 P2 HTTP card, authenticated vote and independent scoped audit", async (t) => {
  const { card, config, connections, source, invoke, db } = proposal(t);
  const auditor = {
    session: card.session,
    token: token(),
    expires: Date.now() + 60000,
    content: false,
  };
  const { app, control } = createApi({ ...config, auditor }, () => {});
  connections.add(control.db);
  const get = (path, who = config) => request(app, who, null, path);
  const path = `/approvals/${card.id}`;
  const view = await (await get(path)).json();
  assert.equal(view.text, source.text);
  assert.equal(JSON.parse(view.escaped), source.text);
  const vote = { revision: view.revision, digest: view.digest, action: "approve", key: "1" };
  for (const who of [auditor, { token: token() }]) {
    assert.equal((await get(path, who)).status, 401);
    assert.equal((await request(app, who, vote, `${path}/decisions`)).status, 401);
  }
  for (const extra of ['"key":"wrong"', '"k\\u0065y":"x"', '"text":"other"']) {
    const response = await app.request(`${path}/decisions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.token}` },
      body: `{${extra},${JSON.stringify(vote).slice(1)}`,
    });
    assert.equal(response.status, 400);
  }
  assert.equal((await request(app, config, vote, `${path}/decisions`)).status, 200);
  assert.equal(
    (await request(app, config, { ...vote, action: "deny" }, `${path}/decisions`)).status,
    409,
  );
  assert.equal(invoke(), "confirmed");
  const trail = `/audit/runs/${view.run}`;
  const audit = await (await get(trail, auditor)).json();
  assert.equal(audit.approval.receipt.verified, true);
  assert.equal(audit.approval.detail, undefined);
  const link = `/evidence/${view.target}`;
  assert.equal((await get(link, auditor)).status, 404);
  assert.equal((await (await get(link)).json()).text, source.text);
  db.exec("UPDATE binding SET enabled=0");
  for (const who of [config, auditor]) assert.equal((await get(trail, who)).status, 401);
});
