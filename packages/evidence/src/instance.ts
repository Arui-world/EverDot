import { randomUUID } from "node:crypto";
import { closeSync, openSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export function instanceRoot(dir: string, init: boolean, marker: string) {
  const path = join(dir, marker),
    file = join(dir, "control.db");
  if (init) {
    if (readdirSync(dir).length) throw Error("expected empty directory");
    writeFileSync(path, randomUUID(), { flag: "wx", mode: 0o600, flush: true });
    closeSync(openSync(file, "wx", 0o600));
  }
  const stamp = () =>
    JSON.stringify([
      ...[dir, path, file].map((p) => {
        const st = lstatSync(p, { bigint: true });
        if (
          st.isSymbolicLink() ||
          (p === dir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1n) ||
          (p === path && st.size !== 36n)
        )
          throw Error("unsafe instance");
        return [st.dev, st.ino, st.birthtimeNs].join("/");
      }),
      readFileSync(path, "utf8"),
    ]);
  const identity = stamp();
  return { identity, current: () => identity === stamp() };
}
