import { memoryRoutes } from "./memory.js";
import { openMemoryControl } from "./control.js";
import { web } from "./web.js";
import { goalRoutes } from "./goals.js";
import { privateApi } from "../../../packages/channels/src/http.js";
import { routes } from "./approvals.js";
import { type Config, openBrowserControl, openControl } from "./control.js";

export function createApi(
  config: Config,
  wake: () => void,
  browser?: "init" | "open" | "memory" | "memory-init",
) {
  const control =
    browser === "memory" || browser === "memory-init"
      ? openMemoryControl(config, browser === "memory-init")
      : browser
        ? openBrowserControl(config, browser === "init")
        : openControl(config);
  try {
    return {
      control,
      app: privateApi(
        control,
        config.token,
        wake,
        (app) => {
          web(app);
          if (control.approvals) routes(app, control, config, wake);
        },
        (app) => {
          if (control.memory) memoryRoutes(app, control, wake);
          goalRoutes(app, control, wake);
        },
      ),
    };
  } catch (error) {
    control.db.close();
    throw error;
  }
}
