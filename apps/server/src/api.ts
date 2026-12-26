import { privateApi } from "../../../packages/channels/src/http.js";
import { type Config, openControl } from "./control.js";

export function createApi(config: Config, wake: () => void) {
  const control = openControl(config);
  return { control, app: privateApi(control, config.token, wake) };
}
