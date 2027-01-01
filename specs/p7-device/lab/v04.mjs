// Linux, synthetic identities, throwaway NSS database and browser profile only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, lstatSync, chmodSync } from "node:fs";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { createServer as local, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export async function lab(run) {
  const { chromium } = createRequire(import.meta.url)(process.env.EVERDOT_PLAYWRIGHT);
  const home = mkdtempSync(join(tmpdir(), "everdot-login-"));
  const env = { HOME: home, PATH: process.env.PATH, LANG: "C.UTF-8" };
  const close = [];
  const command = (name, ...args) => execFileSync(name, args, { cwd: home, env, stdio: "ignore" });
  try {
    const nss = join(home, ".pki/nssdb");
    mkdirSync(nss, { recursive: true });
    command(
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      "key",
      "-out",
      "cert",
      "-subj",
      "/CN=one.everdot.test",
      "-addext",
      "subjectAltName=DNS:one.everdot.test,DNS:two.everdot.test",
    );
    command("certutil", "-N", "-d", "sql:" + nss, "--empty-password");
    command("certutil", "-A", "-d", "sql:" + nss, "-i", "cert", "-n", "lab", "-t", "P,,");
    const tls = { key: readFileSync(join(home, "key")), cert: readFileSync(join(home, "cert")) };
    async function listen(server) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      close.push(() => server.close());
      return server.address().port;
    }
    async function browser() {
      const context = await chromium.launchPersistentContext(join(home, "browser"), {
        headless: true,
        executablePath: "/usr/bin/chromium",
        chromiumSandbox: true,
        env,
        args: [
          "--no-proxy-server",
          "--disable-background-networking",
          "--host-resolver-rules=MAP one.everdot.test 127.0.0.1, MAP two.everdot.test 127.0.0.1, MAP * ~NOTFOUND",
        ],
      });
      close.push(() => context.close());
      console.log("Chromium", context.browser().version());
      return context;
    }
    // The kernel gates access to a separate local management channel.
    async function owner(approve) {
      const path = join(home, "owner.sock");
      const server = local((socket) =>
        socket.on("data", (data) => {
          socket.end(approve(data.toString()) ? "ok" : "denied");
        }),
      );
      server.listen(path);
      await once(server, "listening");
      close.push(() => server.close());
      chmodSync(path, 0o600);
      for (const [file, mode] of [
        [home, 0o700],
        [path, 0o600],
      ]) {
        const s = lstatSync(file);
        assert.equal(s.uid, process.geteuid());
        assert.equal(s.mode & 0o777, mode);
      }
      return async (id) => {
        const client = connect(path);
        client.write(id);
        const [message] = await once(client, "data");
        client.destroy();
        return message.toString();
      };
    }
    await run({ home, tls, listen, browser, owner });
  } finally {
    for (const fn of close.reverse()) await fn();
    rmSync(home, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href)
  await lab(async ({ home, tls, listen, browser, owner }) => {
    const db = new DatabaseSync(join(home, "experiment.db"));
    db.exec(
      "CREATE TABLE requests(id TEXT PRIMARY KEY, proof TEXT, approved INTEGER, generation INTEGER)",
    );
    const hash = (s) => createHash("sha256").update(s).digest("hex");
    let active = 1;
    const approve = await owner(
      (id) =>
        db
          .prepare("UPDATE requests SET approved=1 WHERE id=? AND approved=0 AND generation=?")
          .run(id, active).changes === 1,
    );
    const server = createServer(tls, (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      if (req.headers.host !== host) {
        res.writeHead(403);
        return res.end("denied");
      }
      if (req.url === "/request") {
        const id = randomUUID(),
          proof = randomUUID();
        db.prepare("INSERT INTO requests VALUES(?,?,0,?)").run(id, hash(proof), active);
        res.setHeader(
          "Set-Cookie",
          "__Host-lab=" + proof + "; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=600",
        );
        return res.end(id);
      }
      const proof = req.headers.cookie?.match(/^__Host-lab=([a-f0-9-]+)$/)?.[1];
      const row =
        proof &&
        db
          .prepare("SELECT id FROM requests WHERE approved=1 AND proof=? AND generation=?")
          .get(hash(proof), active);
      res.end(row ? "yes" : "no");
    });
    const port = await listen(server),
      host = "one.everdot.test:" + port,
      base = "https://" + host;
    let context = await browser();
    const page = async (ctx) => {
      const p = await ctx.newPage();
      await p.goto(base);
      return p;
    };
    const other = await context.browser().newContext();
    const [a, b] = await Promise.all([page(context), page(other)]);
    const get = (p, path = "/") => p.evaluate(async (path) => (await fetch(path)).text(), path);
    const [first, second] = await Promise.all([get(a, "/request"), get(b, "/request")]);
    assert.notEqual(first, second);
    assert.equal(await get(a), "no");
    assert.equal(await approve(second), "ok");
    assert.equal(await approve(second), "denied");
    assert.equal(await get(a), "no");
    assert.equal(await get(b), "yes");
    assert.equal(await approve(first), "ok");
    assert.equal(await get(await page(context)), "yes");
    assert.equal(await a.evaluate(() => document.cookie), "");
    const one = await context.cookies(base);
    assert.equal(one.length, 1);
    assert.equal(one[0].secure && one[0].httpOnly && one[0].sameSite === "Strict", true);
    assert.equal((await context.cookies("https://two.everdot.test:" + port)).length, 0);
    assert.equal(
      (await context.cookies("https://one.everdot.test:" + (port === 65535 ? port - 1 : port + 1)))
        .length,
      1,
    );
    const wrong = await a.goto("https://two.everdot.test:" + port);
    assert.equal(wrong.status(), 403);
    await other.close();
    await context.close();
    context = await browser();
    const reopened = await page(context);
    assert.equal(await get(reopened), "yes");
    active++;
    assert.equal(await get(reopened), "no");
    assert.equal(db.prepare("SELECT count(*) n FROM requests WHERE generation=?").get(active).n, 0);
    db.close();
    console.log(
      "V04: owner channel, separate approvals, cookie boundary, restart and epoch checks passed",
    );
  });
