import { originalText } from "./approval.js";

export type DeviceTask = {
  key: string;
  device: string;
  pairing: number;
  application: string;
  process: string;
  window: string;
  control: string;
  snapshot: string;
  expires: number;
} & (
  | { action: "read" }
  | { action: "write"; text: string }
  | { action: "capture"; x: number; y: number; width: number; height: number }
);

export const devicePolicy = "device-v1";
export function deviceId(x: unknown): x is string {
  return typeof x === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(x);
}

// Normalize once at the trusted owner boundary. No caller-provided script, path or fallback action.
export function deviceTask(value: DeviceTask): DeviceTask {
  const { key, device, pairing, application, process, window, control, snapshot, expires, action } =
    value;
  if (
    ![key, device, application, process, window, control].every(deviceId) ||
    typeof snapshot !== "string" ||
    !/^[0-9a-f]{64}$/.test(snapshot) ||
    !Number.isSafeInteger(pairing) ||
    pairing < 1 ||
    !Number.isSafeInteger(expires)
  )
    throw Error("invalid target");
  const base = { key, device, pairing, application, process, window, control, snapshot, expires };
  let result: DeviceTask;
  if (action === "read") result = { ...base, action };
  else if (action === "write")
    result = { ...base, action, text: originalText({ text: value.text }) };
  else if (action === "capture") {
    const { x, y, width, height } = value;
    if (
      ![x, y, width, height].every(Number.isSafeInteger) ||
      x < 0 ||
      y < 0 ||
      width <= 0 ||
      height <= 0 ||
      x + width > 16384 ||
      y + height > 16384 ||
      width * height > 2097152
    )
      throw Error("invalid region");
    result = { ...base, action, x, y, width, height };
  } else throw Error("unsupported action");
  if (
    Object.keys(value).length !== Object.keys(result).length ||
    !Object.keys(result).every((k) => Object.hasOwn(value, k))
  )
    throw Error("invalid fields");
  return result;
}

export type DevicePermit = {
  owner: string;
  dot: string;
  session: string;
  authority: number;
  goal: string;
  event: string;
  operation: string;
  digest: string;
  connection: string;
  lease: number;
  deadline: number;
  task: DeviceTask;
};
export function deviceMessage(kind: "redeem" | "receipt", permit: DevicePermit, effect: string) {
  const {
    owner,
    dot,
    session,
    authority,
    goal,
    event,
    operation,
    digest,
    connection,
    lease,
    deadline,
    task,
  } = permit;
  return JSON.stringify([
    devicePolicy,
    kind,
    owner,
    dot,
    session,
    authority,
    goal,
    event,
    operation,
    digest,
    connection,
    lease,
    deadline,
    deviceTask(task),
    effect,
  ]);
}
export function deviceChallenge(
  kind: "pair" | "connect",
  owner: string,
  session: string,
  authority: number,
  device: string,
  pairing: number,
  nonce: string,
  expires: number,
) {
  return JSON.stringify([
    devicePolicy,
    kind,
    owner,
    session,
    authority,
    device,
    pairing,
    nonce,
    expires,
  ]);
}
