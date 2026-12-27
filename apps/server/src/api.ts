import { privateApi } from "../../../packages/channels/src/http.js";
import { routes } from "./approvals.js";
import { type Config, openControl } from "./control.js";

export function createApi(config: Config, wake: () => void) {
  const control = openControl(config);
  try {
    return {
      control,
      app: privateApi(
        control,
        config.token,
        wake,
        control.approvals ? (app) => routes(app, control, config, wake) : undefined,
      ),
    };
  } catch (error) {
    control.db.close();
    throw error;
  }
}
