import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { objectTuple, type ObjectProof } from "../../core/src/browser-manifest.js";
import { checkedBytes, sha256, type ContentRule } from "./browser-content.js";
import { root, validateKeys, type Keys } from "./vault.js";

const header = Buffer.from("EVB1");
const overhead = 4 + 12 + 16;
export function browserVault(dir: string, config: Keys) {
  const keys = structuredClone(config);
  validateKeys(keys);
  const directory = root(dir);
  function binding(proof: ObjectProof, version: string) {
    if (
      !/^[a-f0-9-]{36}$/.test(proof.key) ||
      root(dir) !== directory ||
      !Object.hasOwn(keys.versions, version)
    )
      throw Error("unsafe object");
    const pair = keys.versions[version];
    if (!pair) throw Error("unknown object key");
    return {
      path: join(dir, `browser-${proof.key}.enc`),
      key: Buffer.from(pair.object, "hex"),
      aad: Buffer.from(JSON.stringify(["browser-v1", version, objectTuple(proof)])),
    };
  }
  function create(proof: ObjectProof, version: string, data: Buffer) {
    const { path, key, aad } = binding(proof, version);
    if (data.length !== proof.length || sha256(data) !== proof.digest)
      throw Error("source changed");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad);
    const contents = Buffer.concat([
      header,
      nonce,
      cipher.update(data),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    const fd = openSync(path, "wx", 0o600);
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  function read(proof: ObjectProof, version: string, rule: ContentRule, expected?: string) {
    const { path, key, aad } = binding(proof, version);
    const before = lstatSync(path, { bigint: true });
    const identity = [before.dev, before.ino].join("/");
    if (
      rule.type !== proof.type ||
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size !== BigInt(proof.length + overhead) ||
      (expected !== undefined && identity !== expected)
    )
      throw Error("changed browser object");
    const fd = openSync(path, "r");
    try {
      const verify = () => {
        const info = fstatSync(fd, { bigint: true });
        if (
          info.ino !== before.ino ||
          info.dev !== before.dev ||
          info.size !== before.size ||
          info.nlink !== 1n
        )
          throw Error("changed browser file");
      };
      verify();
      const payload = Buffer.alloc(Number(before.size));
      let pos = 0;
      while (pos < payload.length) {
        const n = readSync(fd, payload, pos, payload.length - pos, pos);
        if (!n) throw Error("truncated browser object");
        pos += n;
      }
      verify();
      if (!payload.subarray(0, 4).equals(header)) throw Error("invalid envelope");
      const decipher = createDecipheriv("aes-256-gcm", key, payload.subarray(4, 16));
      decipher.setAAD(aad);
      decipher.setAuthTag(payload.subarray(-16));
      const data = checkedBytes(
        [decipher.update(payload.subarray(16, -16)), decipher.final()],
        rule,
      );
      if (sha256(data) !== proof.digest) throw Error("object mismatch");
      return { data, identity };
    } finally {
      closeSync(fd);
    }
  }
  return { create, read, version: keys.active };
}
