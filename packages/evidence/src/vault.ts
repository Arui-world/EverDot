import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { type Intent, bytes, originalText, snapshot } from "../../core/src/approval.js";

export const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export type Keys = { active: string; versions: Record<string, { ledger: string; object: string }> };
type Ref = Intent & { digest: string };
export function validateKeys(keys: Keys) {
  const seen = new Set<string>();
  if (!keys || typeof keys.active !== "string" || !Object.hasOwn(keys.versions, keys.active))
    throw Error("missing key");
  for (const [id, pair] of Object.entries(keys.versions)) {
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(id)) throw Error("invalid key id");
    for (const key of [pair.ledger, pair.object]) {
      if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key) || seen.has(key))
        throw Error("invalid key");
      seen.add(key);
    }
  }
}
export function root(dir: string) {
  const info = lstatSync(dir, { bigint: true });
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    realpathSync.native(dir) !== resolve(dir) ||
    (process.platform !== "win32" &&
      ((info.mode & 0o077n) !== 0n || info.uid !== BigInt(process.getuid?.() ?? -1)))
  )
    throw Error("unsafe root");
  return [info.dev, info.ino].join("/");
}
function receipt(i: Ref, text: string) {
  return {
    version: 1,
    id: i.id,
    dot: i.dot,
    effectKey: i.effectKey,
    target: i.target,
    digest: i.digest,
    bytes: bytes(text),
    sha256: hash(text),
  };
}
export function vault(dir: string, config: Keys) {
  const keys = structuredClone(config);
  validateKeys(keys);
  const identity = root(dir);
  function path(id: string) {
    if (root(dir) !== identity || !/^[a-f0-9-]{36}$/.test(id)) throw Error("unsafe target");
    return join(dir, `artifact-${id}.enc`);
  }
  type Purpose = "intent" | "result" | "object" | "memory" | "usage";
  type SealRef = Pick<Ref, "session" | "dot" | "event" | "id" | "effectKey" | "target" | "digest">;
  function secret(p: Purpose, id: string) {
    const pair = keys.versions[id];
    if (!pair || !Object.hasOwn(keys.versions, id)) throw Error("key unavailable");
    return Buffer.from(p === "object" ? pair.object : pair.ledger, "hex");
  }
  function aad(p: Purpose, i: SealRef, id: string) {
    return Buffer.from(
      JSON.stringify([1, id, p, i.session, i.dot, i.event, i.id, i.effectKey, i.target, i.digest]),
    );
  }
  function seal(p: Purpose, i: SealRef, data: string) {
    const id = keys.active;
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", secret(p, id), nonce);
    cipher.setAAD(aad(p, i, id));
    const encrypted = Buffer.concat([cipher.update(data, "utf8"), cipher.final()]);
    return JSON.stringify([
      1,
      id,
      nonce.toString("hex"),
      cipher.getAuthTag().toString("hex"),
      encrypted.toString("base64"),
    ]);
  }
  function open(p: Purpose, i: SealRef, s: string) {
    const [v, id, n, t, b] = JSON.parse(s);
    if (
      v !== 1 ||
      typeof id !== "string" ||
      typeof b !== "string" ||
      !/^[a-f0-9]{24}$/.test(n) ||
      !/^[a-f0-9]{32}$/.test(t) ||
      Buffer.from(b, "base64").toString("base64") !== b ||
      JSON.stringify([v, id, n, t, b]) !== s
    )
      throw Error("invalid envelope");
    const decipher = createDecipheriv("aes-256-gcm", secret(p, id), Buffer.from(n, "hex"));
    decipher.setAAD(aad(p, i, id));
    decipher.setAuthTag(Buffer.from(t, "hex"));
    return Buffer.concat([decipher.update(b, "base64"), decipher.final()]).toString("utf8");
  }
  function read(i: Ref) {
    const name = path(i.target);
    const stat = lstatSync(name, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 600000n)
      throw Error("invalid object");
    const fd = openSync(name, "r");
    try {
      const actual = fstatSync(fd, { bigint: true });
      if (actual.ino !== stat.ino || actual.dev !== stat.dev || actual.size !== stat.size)
        throw Error("object changed");
      const decoded = open("object", i, readFileSync(fd, "utf8"));
      const { text } = JSON.parse(decoded);
      originalText({ text });
      const proof = receipt(i, text);
      if (
        i.digest !== hash(snapshot(i, text)) ||
        JSON.stringify({ receipt: proof, text }) !== decoded
      )
        throw Error("receipt mismatch");
      return { text, proof };
    } finally {
      closeSync(fd);
    }
  }
  function create(i: Ref, text: string) {
    if (hash(snapshot(i, originalText({ text }))) !== i.digest) throw Error("invalid snapshot");
    const encoded = seal("object", i, JSON.stringify({ receipt: receipt(i, text), text }));
    const fd = openSync(path(i.target), "wx", 0o600);
    try {
      writeFileSync(fd, encoded);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  const identifiers = Object.fromEntries(
    Object.entries(keys.versions).map(([id, k]) => [
      id,
      hash(JSON.stringify([id, k.ledger, k.object])),
    ]),
  );
  return { create, read, seal, open, identifiers };
}
export type Vault = ReturnType<typeof vault>;
