import { createHash } from "node:crypto";
import type { DevicePermit } from "../../core/src/device.js";

// A trusted verifier supplies the actual bounds and expected pixel digest independently
// of the node. No image codec, metadata or extra bytes cross the evidence boundary.
export type CaptureProof = {
  operation: string;
  digest: string;
  x: number;
  y: number;
  width: number;
  height: number;
  pixels: string;
};
export function checkedCapture(
  p: DevicePermit,
  proof: CaptureProof | undefined,
  rgba: Uint8Array | undefined,
) {
  const a = p.task;
  if (
    a.action !== "capture" ||
    !proof ||
    proof.operation !== p.operation ||
    proof.digest !== p.digest ||
    proof.x !== a.x ||
    proof.y !== a.y ||
    proof.width !== a.width ||
    proof.height !== a.height ||
    !(rgba instanceof Uint8Array) ||
    rgba.byteLength !== 4 * a.width * a.height
  )
    throw Error("invalid capture");
  const raw = Buffer.from(rgba);
  const digest = createHash("sha256").update(raw).digest("hex");
  if (digest !== proof.pixels) throw Error("unverified pixels");
  return { digest, bytes: raw.toString("base64") };
}
