import { web } from "./web.js";
import { goalRoutes } from "./goals.js";
import { privateApi } from "../../../packages/channels/src/http.js";
import { routes } from "./approvals.js";
import { type Config, openBrowserControl, openControl } from "./control.js";

export function createApi(config: Config, wake: () => void, browser?: "init" | "open") {
  const control = browser ? openBrowserControl(config, browser === "init") : openControl(config);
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
        (app) => goalRoutes(app, control, wake),
      ),
    };
  } catch (error) {
    control.db.close();
    throw error;
  }
}
