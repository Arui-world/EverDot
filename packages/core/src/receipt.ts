// Evidence is classified by a trusted adapter. A negative lookup alone is never final.
export type Observation =
  | { kind: "missing" | "unavailable" }
  | { kind: "receipt"; key: string; digest: string }
  | { kind: "excluded"; key: string; digest: string; final: boolean };
export function conclusion(key: string, digest: string, proof: Observation) {
  if (!("key" in proof) || proof.key !== key || proof.digest !== digest) return "unknown";
  if (proof.kind === "receipt") return "confirmed";
  return proof.final ? "not_applied" : "unknown";
}
export function deliveryRecovery(
  key: string,
  digest: string,
  proof: Observation,
  idempotent: boolean,
) {
  const status = conclusion(key, digest, proof);
  if (status === "confirmed") return "delivered";
  if (idempotent && status === "not_applied") return "retry_same_key";
  return "unknown";
}
