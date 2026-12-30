import { openTeam } from "../../dist/apps/server/src/team.js";
import { randomUUID } from "node:crypto";
process.once("message", async ({ config, point, compete }) => {
  const team = openTeam(config);
  const { db, work } = team;
  if (compete) {
    process.send("ready");
    process.once("message", () => {
      try {
        work.change(compete);
        process.send("won");
      } catch {
        process.send("lost");
      }
      db.close();
      process.disconnect();
    });
    return;
  }
  function park() {
    process.send(point);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    throw Error("kill missed");
  }
  const send = (action, args = {}) => work.change({ action, key: randomUUID(), ...args });
  const { dots, groups, version } = team.read();
  const actor = dots[0].id,
    room = groups[0].id;
  const goal = send("send", {
    actor,
    room,
    version,
    text: "synthetic",
    cap: 1,
    limits: { [actor]: 1, [dots[1].id]: 1 },
  }).id;
  if (point === "inbox") park();
  if (point === "assign") {
    send("assign", { goal, version: 1, actor: dots[1].id, text: "review" });
    park();
  }
  const exec = db.exec.bind(db);
  db.exec = (sql) => {
    exec(sql);
    if (sql !== "COMMIT") return;
    const state = db.prepare("SELECT state FROM work").get().state;
    if (point === "claim" && state === "running") park();
    if (point === "reserve" && state === "unknown") park();
    if (
      point === "receipt" &&
      state === "unknown" &&
      db.prepare("SELECT 1 FROM sample_receipt").get()
    )
      park();
  };
  await work.run();
  const c = work.capability;
  for (const action of ["consent", "confirm"])
    await c.update(actor, "http", action, c.card(actor, "http"));
  const status = () => work.show(room, actor).goals[0];
  send("propose", { goal, version: status().version, tool: "record", text: "sample" });
  send("approve", { goal, version: status().version, digest: status().card.digest });
  await work.dispatch();
  throw Error("checkpoint missed");
});
