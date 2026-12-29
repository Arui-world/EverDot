// Lab only. Derive a browser-specific seccomp policy without a host capability grant.
// Upstream: https://github.com/microsoft/playwright/blob/v1.56.1/utils/docker/seccomp_profile.json
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const raw = readFileSync("artifacts/p4/playwright-seccomp.json");
assert.equal(
  createHash("sha256").update(raw).digest("hex"),
  "cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849",
);
const profile = JSON.parse(raw);
assert.equal(profile.defaultAction, "SCMP_ACT_ERRNO");
const rule = profile.syscalls.find((s) => s.names.length === 1 && s.names[0] === "chroot");
assert.deepEqual(rule.includes, { caps: ["CAP_SYS_CHROOT"] });
// Chromium needs chroot inside its own user namespace. The parent remains
// unprivileged, without CAP_SYS_CHROOT or mount access. Do not mount host files.
rule.includes = {};
writeFileSync("artifacts/p4/browser-seccomp.json", JSON.stringify(profile));
