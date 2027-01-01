import { createPublicKey, verify } from "node:crypto";
import { deviceMessage, type DevicePermit } from "../../core/src/device.js";
import { hash } from "../../evidence/src/vault.js";

export function verifyDevice(key: string, message: string, signature: string) {
  if (
    typeof key !== "string" ||
    !/^[A-Za-z0-9+/]{59}=$/.test(key) ||
    typeof signature !== "string" ||
    !/^[A-Za-z0-9+/]{86}==$/.test(signature)
  )
    return false;
  try {
    const publicKey = createPublicKey({
      key: Buffer.from(key, "base64"),
      type: "spki",
      format: "der",
    });
    return (
      publicKey.asymmetricKeyType === "ed25519" &&
      publicKey.export({ format: "der", type: "spki" }).toString("base64") === key &&
      verify(null, Buffer.from(message), publicKey, Buffer.from(signature, "base64"))
    );
  } catch {
    return false;
  }
}

// Kept on the trusted side of the gateway. A transport receipt alone never proves an effect.
export type ApplicationRecord = {
  operation: string;
  digest: string;
  count: number;
  result: "applied" | "observed";
  target: string;
  content: string;
};
export function targetOf(p: DevicePermit) {
  const { application, process, window, control, snapshot } = p.task;
  return hash(JSON.stringify([application, process, window, control, snapshot]));
}
export function checkedEffect(p: DevicePermit, record: ApplicationRecord | undefined) {
  if (
    !record ||
    record.operation !== p.operation ||
    record.digest !== p.digest ||
    record.count !== 1 ||
    record.target !== targetOf(p) ||
    typeof record.content !== "string" ||
    !/^[a-f0-9]{64}$/.test(record.content)
  )
    return null;
  const task = p.task;
  if (
    task.action === "write"
      ? record.result !== "applied" || record.content !== hash(task.text)
      : record.result !== "observed"
  )
    return null;
  return hash(
    JSON.stringify([
      record.operation,
      record.digest,
      record.target,
      record.result,
      record.content,
      record.count,
    ]),
  );
}
export function verifyReceipt(
  p: DevicePermit,
  publicKey: string,
  signature: string,
  record: ApplicationRecord | undefined,
) {
  const effect = checkedEffect(p, record);
  return effect && verifyDevice(publicKey, deviceMessage("receipt", p, effect), signature)
    ? effect
    : null;
}
