import { randomUUID } from "node:crypto";
import { supported } from "./windows-peer.js";
import type { DatabaseSync } from "node:sqlite";
import { hash } from "../../evidence/src/vault.js";
import { evidenceSkill } from "../../core/src/skills.js";
import { exchange, inventory, target, type Transport } from "./team-mcp.js";
type Row = {
  actor: string;
  epoch: string;
  target: string;
  transport: Transport;
  state: string;
  manifest: string | null;
};
export function capabilities(
  db: DatabaseSync,
  write: <T>(fn: () => T) => T,
  revision: () => number,
  dir: string,
) {
  function row(actor: string) {
    revision();
    if (!db.prepare("SELECT 1 FROM dot WHERE enabled=1 AND id=?").get(actor))
      throw Error("inactive");
    return db.prepare("SELECT * FROM capability WHERE actor=?").get(actor) as Row | undefined;
  }
  function log(actor: string, epoch: string, action: string, body: string) {
    db.prepare("INSERT INTO capability_event(actor,epoch,action,digest,at) VALUES(?,?,?,?,?)").run(
      actor,
      epoch,
      action,
      hash(body),
      Date.now(),
    );
  }
  function snapshot(actor: string, transport: Transport, actual: string) {
    const c = row(actor);
    return JSON.stringify({
      instance: hash(String(db.prepare("SELECT identity FROM installation").get()?.identity)),
      actor,
      transport,
      target: actual,
      current: c ?? null,
    });
  }
  function invalidate(actor: string, epoch: string) {
    write(() => {
      if (
        db
          .prepare(
            "UPDATE capability SET state='revoked',epoch=? WHERE actor=? AND epoch=? AND transport='stdio'",
          )
          .run(randomUUID(), actor, epoch).changes
      )
        log(actor, epoch, "invalidate", "stdio");
    });
  }
  function measure(actor: string, transport: Transport) {
    const c = write(() => row(actor));
    let actual: string | undefined;
    try {
      actual = target(transport, dir);
      return actual;
    } finally {
      if (
        transport === "stdio" &&
        c?.transport === transport &&
        c.state !== "revoked" &&
        (actual !== c.target || (c.state !== "discovering" && c.manifest !== inventory))
      )
        invalidate(actor, c.epoch);
    }
  }
  function card(actor: string, transport: Transport) {
    const actual = measure(actor, transport);
    return write(() => snapshot(actor, transport, actual));
  }
  async function update(actor: string, transport: Transport, action: string, expected: string) {
    const actual = measure(actor, transport);
    const epoch = write(() => {
      if (snapshot(actor, transport, actual) !== expected) throw Error("stale consent");
      const c = row(actor);
      if (action === "revoke" && c) {
        db.prepare("UPDATE capability SET state='revoked',epoch=? WHERE actor=?").run(
          randomUUID(),
          actor,
        );
        log(actor, c.epoch, action, expected);
        return;
      }
      if (
        action === "confirm" &&
        c?.state === "discovered" &&
        c.transport === transport &&
        c.target === actual &&
        c.manifest === inventory
      ) {
        db.prepare("UPDATE capability SET state='enabled' WHERE actor=?").run(actor);
        log(actor, c.epoch, action, expected);
        return;
      }
      if (action !== "consent") throw Error("invalid operation");
      const next = randomUUID();
      db.prepare("INSERT OR REPLACE INTO capability VALUES(?,?,?,?,'discovering',NULL)").run(
        actor,
        next,
        actual,
        transport,
      );
      log(actor, next, action, expected);
      return next;
    });
    if (!epoch) return;
    function guard() {
      const c = row(actor);
      if (!c || c.epoch !== epoch || c.state !== "discovering" || c.target !== actual)
        throw Error("revoked");
    }
    const manifest = await exchange(
      transport,
      actual,
      (send) =>
        write(() => {
          guard();
          send?.();
        }),
      undefined,
      undefined,
      dir,
    ).catch((error) => {
      if (transport === "stdio") invalidate(actor, epoch);
      throw error;
    });
    write(() => {
      guard();
      db.prepare("UPDATE capability SET state='discovered',manifest=? WHERE actor=?").run(
        manifest,
        actor,
      );
      log(actor, epoch, "discover", manifest);
    });
  }
  function active(actor: string) {
    const c = row(actor);
    if (
      c?.state !== "enabled" ||
      c.manifest !== inventory ||
      (c.transport === "stdio" ? !supported : c.target !== target(c.transport))
    )
      throw Error("disabled");
    return c;
  }
  function skill(actor: string) {
    row(actor);
    const s = db.prepare("SELECT epoch,enabled FROM skill WHERE actor=?").get(actor);
    return {
      actor,
      epoch: String(s?.epoch ?? "initial"),
      enabled: !!s?.enabled,
      name: evidenceSkill.name,
      version: evidenceSkill.version,
      description: evidenceSkill.description,
    };
  }
  function use(actor: string, epoch: string, action: string, material: string) {
    log(actor, epoch, action, material);
    db.prepare("INSERT INTO skill_use VALUES(?,?,?,?,?,0)").run(
      randomUUID(),
      actor,
      epoch,
      hash(material),
      action,
    );
  }
  function mount(actor: string, expected: string, enable: boolean) {
    write(() => {
      if (skill(actor).epoch !== expected) throw Error("stale skill");
      const epoch = randomUUID();
      db.prepare("INSERT OR REPLACE INTO skill VALUES(?,?,?)").run(actor, epoch, Number(enable));
      use(actor, epoch, enable ? "mount" : "unmount", JSON.stringify(evidenceSkill));
    });
  }
  function load(actor: string, requested: boolean, accept = false) {
    const s = skill(actor);
    if (accept && requested)
      use(
        actor,
        s.epoch,
        s.enabled ? "load" : "deny",
        s.enabled ? JSON.stringify(evidenceSkill) : s.name,
      );
    return { ...s, detail: requested && s.enabled ? evidenceSkill : undefined };
  }
  return {
    card,
    update,
    active,
    invalidate,
    log,
    mount,
    load,
    skill: (actor: string) => write(() => skill(actor)),
  };
}
