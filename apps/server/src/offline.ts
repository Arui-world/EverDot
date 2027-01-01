import { migrateDelivery, type Action } from "./migration.js";
import { requireState } from "./generation.js";

async function offline() {
  const {
    EVERDOT_DATA: dir,
    EVERDOT_KEYS: keys,
    EVERDOT_HOST: host,
    EVERDOT_TOKEN: token,
    EVERDOT_PIN: pin,
    EVERDOT_TARGET: target,
    EVERDOT_BACKUP: backup,
    EVERDOT_MIGRATION_ID: id,
  } = process.env;
  const [action, confirmation, ...extra] = process.argv.slice(2);
  requireState(
    process.platform === "linux" &&
      process.arch === "x64" &&
      process.versions.node.startsWith("24."),
  );
  requireState(dir && keys && host && token && pin && target && backup && id);
  requireState(
    action && ["seal", "prepare", "activate", "abort", "status"].includes(action) && !extra.length,
  );
  // No implicit cutover or rollback. Bind each operator confirmation to this
  // operation and stage, not to a persistent environment switch.
  requireState(confirmation === (action === "status" ? undefined : `--confirm-${action}=${id}`));
  const config = {
    dir,
    host,
    backup,
    token,
    keys: JSON.parse(keys),
    principal: "test_user",
    dot: "test_dot",
    chat: "private",
  };
  const result = await migrateDelivery(config, pin, action as Action, target, id);
  console.log(JSON.stringify(result));
}
offline().catch(() => {
  console.error("Offline request refused. Preserve all directories and check status.");
  process.exitCode = 1;
});
