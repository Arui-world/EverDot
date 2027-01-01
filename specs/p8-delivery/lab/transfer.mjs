import { migrateDelivery } from "../../../dist/apps/server/src/migration.js";
process.once("message", async ({ config, pin, action, to, id, point, now, late }) => {
  try {
    if (now !== undefined && !late) Date.now = () => now;
    const result = await migrateDelivery(config, pin, action, to, id, (stage) => {
      if (late && stage === "switching") Date.now = () => now;
      if (stage !== point) return;
      process.send({ stage, id });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
      throw Error("not killed");
    });
    process.send({ result });
  } catch (error) {
    process.send({ failure: error.stack.split("\n").slice(0, 5).join("\n") });
  }
  process.disconnect();
});
