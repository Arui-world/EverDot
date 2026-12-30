import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import {
  closeSync,
  constants,
  copyFileSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { hash } from "../../evidence/src/vault.js";

export const supported =
  process.platform === "win32" && process.arch === "x64" && process.version === "v24.16.0";
// Fixed Windows profile. No modules outside System32 or package resolution in the child.
const libraries =
  "advapi32 bcrypt bcryptprimitives combase crypt32 cryptbase cryptsp dbgcore dbghelp dhcpcsvc dhcpcsvc6 dnsapi gdi32 gdi32full imm32 iphlpapi kernel.appcore kernel32 kernelbase msvcp_win msvcrt mswsock napinsp nlansp_c nsi ntdll ole32 oleaut32 pnrpnsp powrprof rpcrt4 rsaenh sechost shell32 ucrtbase umpdc user32 userenv uxtheme win32u winmm winrnr wintypes ws2_32 wshbth".split(
    " ",
  );
function ensure(ok: unknown): asserts ok {
  if (!ok) throw Error("unverified Windows peer");
}
function digest(path: string) {
  const fd = openSync(path, "r");
  try {
    const h = createHash("sha256"),
      b = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = readSync(fd, b);
      if (!n) return h.digest("hex");
      h.update(b.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

function bindings() {
  const k = createRequire(import.meta.url)("koffi") as typeof import("koffi") & { version: string };
  ensure(k.version === "2.14.1");
  const kernel = k.load("kernel32.dll"),
    adv = k.load("advapi32.dll");
  const b = Buffer.alloc(1024);
  const n = kernel.func("uint32 GetSystemDirectoryW(void*,uint32)")(b, 512);
  ensure(n > 0 && n < 512);
  return {
    system: b.toString("utf16le", 0, 2 * n),
    open: kernel.func("intptr_t CreateFileW(str16,uint32,uint32,void*,uint32,uint32,intptr_t)"),
    close: kernel.func("int CloseHandle(intptr_t)"),
    final: kernel.func("uint32 GetFinalPathNameByHandleW(intptr_t,void*,uint32,uint32)"),
    info: kernel.func("int GetFileInformationByHandle(intptr_t,void*)"),
    drive: kernel.func("uint32 GetDriveTypeW(str16)"),
    volume: kernel.func(
      "int GetVolumeInformationW(str16,void*,uint32,void*,void*,void*,void*,uint32)",
    ),
    descriptor: adv.func(
      "int ConvertStringSecurityDescriptorToSecurityDescriptorW(str16,uint32,_Out_ void**,void*)",
    ),
    protect: adv.func("int SetKernelObjectSecurity(intptr_t,uint32,void*)"),
    free: kernel.func("void* LocalFree(void*)"),
    process: kernel.func("intptr_t OpenProcess(uint32,int,uint32)"),
    image: kernel.func("int QueryFullProcessImageNameW(intptr_t,uint32,void*,void*)"),
  };
}
let native: ReturnType<typeof bindings> | undefined;

// Keep each ancestor open without FILE_SHARE_DELETE. Reject reparse points,
// alternate namespaces and aliases before using path-based Node APIs.
export function pin(dir: string, script: string, inventory: string) {
  ensure(supported);
  native ??= bindings();
  const api = native;
  const handles: number[] = [],
    dirs = new Set<string>();
  const cwd = join(resolve(dir), ".stdio-peer"),
    exe = join(cwd, "node.exe");
  let created = false,
    copied = false;
  function release() {
    try {
      if (copied) {
        api.close(handles.pop());
        unlinkSync(exe);
      }
    } finally {
      while (handles.length) api.close(handles.pop());
      if (created) rmdirSync(cwd);
    }
  }
  function lock(path: string, folder = false, seal = false): number {
    const parent = dirname(path);
    if (parent === path) {
      const fs = Buffer.alloc(64);
      ensure(
        /^[a-z]:\\$/i.test(path) &&
          api.drive(path) === 3 &&
          api.volume(path, null, 0, null, null, null, fs, 32) &&
          fs.toString("utf16le").split("\0")[0] === "NTFS",
      );
    } else if (!dirs.has(parent)) lock(parent, true);
    const h = api.open(
      path,
      folder ? (seal ? 0x40081 : 0x81) : 0x80000000,
      1,
      null,
      3,
      0x02200000,
      0,
    );
    ensure(h !== -1);
    handles.push(h);
    const info = Buffer.alloc(52),
      buf = Buffer.alloc(2048);
    const n = api.final(h, buf, 1024, 0);
    ensure(
      n > 0 &&
        n < 1024 &&
        buf.toString("utf16le", 0, n * 2).toLowerCase() === `\\\\?\\${path}`.toLowerCase(),
    );
    ensure(api.info(h, info) && (info.readUInt32LE() & 0x410) === (folder ? 16 : 0));
    if (folder) dirs.add(path);
    return h;
  }
  try {
    const base = resolve(dir);
    lock(base, true);
    lock(process.execPath);
    const modules = libraries.map((name) => join(api.system, `${name}.dll`));
    const dependencies = modules.map((path) => {
      lock(path);
      return [basename(path), digest(path)];
    });
    const binary = digest(process.execPath);
    const root = dirname(createRequire(import.meta.url).resolve("koffi"));
    const launcher = ["index.js", "package.json", "build/koffi/win32_x64/koffi.node"].map(
      (name) => {
        const path = join(root, name);
        lock(path);
        return [name, digest(path)];
      },
    );
    const args = [
      "--no-addons",
      "--no-global-search-paths",
      "--input-type=commonjs",
      "--eval",
      script,
      inventory,
    ];
    // libuv fills missing Windows variables from the parent, even with env: {}.
    const env = {
      SystemRoot: dirname(api.system),
      WINDIR: dirname(api.system),
      PATH: api.system,
      SYSTEMDRIVE: api.system.slice(0, 2),
      HOMEDRIVE: "",
      HOMEPATH: "",
      LOGONSERVER: "",
      TEMP: "",
      USERDOMAIN: "",
      USERNAME: "",
      USERPROFILE: "",
    };
    const stat = statSync(base, { bigint: true });
    const target = JSON.stringify({
      service: "everdot-local-sample",
      version: 1,
      transport: "stdio",
      protocol: "2025-06-18",
      command: ".stdio-peer/node.exe",
      interpreter: process.version,
      binary,
      source: hash(process.execPath),
      cwd: hash(cwd),
      directory: [String(stat.dev), String(stat.ino)],
      args: [...args.slice(0, 4), hash(script), hash(inventory)],
      environment: Object.keys(env),
      environmentVersion: hash(JSON.stringify(env)),
      system: hash(api.system),
      dependencies,
      launcher,
    });
    function stage() {
      mkdirSync(cwd);
      created = true;
      const h = lock(cwd, true, true);
      copyFileSync(process.execPath, exe, constants.COPYFILE_EXCL);
      lock(exe);
      copied = true;
      // Protect only our freshly created directory. No new DLLs, subdirectories
      // or reparse data. An explicit OWNER RIGHTS ACE suppresses implicit WRITE_DAC.
      const descriptor = [null];
      ensure(
        api.descriptor(
          "D:P(D;;0x00000116;;;WD)(A;;FRFXSD;;;OW)(A;;FRFXSD;;;SY)",
          1,
          descriptor,
          null,
        ),
      );
      try {
        ensure(api.protect(h, 0x80000004, descriptor[0]));
      } finally {
        api.free(descriptor[0]);
      }
      ensure(
        readdirSync(cwd).join() === "node.exe" &&
          statSync(exe).nlink === 1 &&
          digest(exe) === binary,
      );
    }
    function checkImage(pid: number) {
      const h = api.process(0x1000, 0, pid);
      ensure(h);
      try {
        const path = Buffer.alloc(2048),
          len = Buffer.alloc(4);
        len.writeUInt32LE(1024);
        ensure(
          api.image(h, 0, path, len) &&
            path.toString("utf16le", 0, 2 * len.readUInt32LE()).toLowerCase() === exe.toLowerCase(),
        );
      } finally {
        api.close(h);
      }
    }
    return { target, exe, cwd, args, env, modules, stage, checkImage, release };
  } catch (e) {
    release();
    throw e;
  }
}
