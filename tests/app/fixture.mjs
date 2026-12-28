import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "everdot-private-"));
  const connections = new Set();
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = {
    dir,
    token: randomBytes(32).toString("hex"),
    principal: "user",
    dot: "dot",
    chat: "private",
  };
  return { config, connections };
}
export function request(app, config, body, path = "/messages") {
  return app.request(path, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}
export function restoreSchema6(db) {
  db.exec(`DROP TRIGGER goal_authority;DROP TRIGGER goal_decided;
 DROP TABLE goal_delivery; DROP TABLE goal_request; DROP TABLE goal_step;
 DROP TABLE goal_history; DROP TABLE goal_command; DROP TABLE goal; PRAGMA user_version=6;`);
}
