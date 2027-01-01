import {
  constants,
  copyFileSync,
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { root, vault, hash } from "../../../packages/evidence/src/vault.js";
import { snapshot } from "../../../packages/core/src/approval.js";
import { verifySealedStep } from "../../../packages/runtime/src/goal-store.js";
import { ledger } from "../../../packages/worker/src/ledger.js";
import { goalView, prepareViews } from "../../../packages/worker/src/goal-results.js";
import { getGoal, sameGrant } from "../../../packages/worker/src/goals.js";
import { queueBlocked } from "../../../packages/worker/src/inbox.js";
import { type Config, checkKeyRing, transaction } from "./control.js";
import {
  type Location,
  file,
  identity,
  journal,
  locked,
  pin,
  requireState,
  separate,
  syncDirectory,
  validate,
  version,
} from "./generation.js";

function entries(dir: string) {
  return readdirSync(dir)
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const physical = file(path);
      const data = readFileSync(path);
      requireState(physical === file(path));
      return { name, physical, size: data.length, digest: hash(data.toString("base64")) };
    });
}
function payload(dir: string) {
  return entries(dir).map(({ name, size, digest }) => ({ name, size, digest }));
}
function matches(dir: string, list: ReturnType<typeof payload>) {
  requireState(JSON.stringify(payload(dir)) === JSON.stringify(list));
}
function fingerprint(dir: string) {
  return hash(JSON.stringify(entries(dir)));
}
function syncFiles(dir: string) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    file(path);
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  syncDirectory(dir);
}

// Validate the closed set of files, not just the copied SQLite header.
// No fallback to an SDK open, initializer, migration or live ledger mutation.
async function inspect(config: Config, loc: Location, checkExpiry: (deadline: number) => number) {
  const { dir, session } = loc;
  requireState(config.keys && identity(dir, session) === loc.files);
  const objects = vault(dir, config.keys);
  const names = new Set(readdirSync(dir));
  requireState(names.delete("control.db") && names.delete("delivery-host.db"));
  requireState(names.delete(`${session}.lock.db`));
  for (const suffix of ["-wal", "-shm", "-journal"])
    requireState(!names.has(`control.db${suffix}`));
  const db = new DatabaseSync(`${pathToFileURL(join(dir, "control.db")).href}?immutable=1`, {
    readOnly: true,
  });
  try {
    validate(db, loc);
    checkKeyRing(db, objects.identifiers, false);
    requireState(
      db.prepare("PRAGMA integrity_check").get()?.integrity_check === "ok" &&
        !db.prepare("PRAGMA foreign_key_check").get(),
    );
    requireState(
      db
        .prepare(
          "SELECT 1 FROM binding WHERE session=? AND verifier=? AND principal=? AND dot=? AND chat=?",
        )
        .get(session, hash(config.token), config.principal, config.dot, config.chat),
    );
    requireState(
      !queueBlocked(db) &&
        !db.prepare("SELECT 1 FROM inbox WHERE owner IS NOT NULL AND expires>?").get(Date.now()),
    );
    requireState(
      !db
        .prepare(
          "SELECT 1 FROM goal_request WHERE state IN ('reserved','admitted','armed','returned')",
        )
        .get(),
    );
    requireState(
      !db
        .prepare(
          "SELECT 1 FROM event e LEFT JOIN goal_step s ON e.id=s.event WHERE s.event IS NULL OR e.state NOT IN ('pending','done')",
        )
        .get(),
    );
    requireState(!db.prepare("SELECT 1 FROM delivery WHERE state='started'").get());
    const book = ledger(
      db,
      () => {
        throw Error("offline");
      },
      session,
      objects,
    );
    const steps = db
      .prepare(`SELECT s.*,e.input,e.submission,e.task,e.state AS eventState,g.spec,g.authority,g.state AS goalState,
     g.session,g.dot,g.principal,g.chat FROM goal_step s JOIN event e ON e.id=s.event JOIN goal g ON s.goal=g.id ORDER BY s.event`)
      .all();
    let expiry = Infinity;
    const mappings = [];
    for (const row of steps) {
      const event = String(row.event);
      requireState(
        row.authority === loc.authority &&
          row.session === session &&
          row.dot === config.dot &&
          row.principal === config.principal &&
          row.chat === config.chat,
      );
      requireState(sameGrant(db, event));
      const name = `${session}.sqlite.${event}`;
      requireState(names.delete(name) && file(join(dir, name)) === row.fileId);
      const card = book.byEvent(event);
      let pending: Parameters<typeof verifySealedStep>[3];
      if (card) {
        const text = JSON.parse(String(row.spec)).text;
        const value = snapshot(card, text);
        requireState(
          card.authority === loc.authority &&
            card.session === session &&
            card.principal === config.principal &&
            card.chat === config.chat &&
            card.dot === config.dot &&
            objects.open("intent", card, card.secret) === value &&
            hash(value) === card.digest,
        );
        if (card.status === "confirmed") {
          requireState(
            card.state === "consumed" &&
              book.verify(card).text === text &&
              names.delete(`artifact-${card.target}.enc`),
          );
        } else {
          requireState(
            card.state === "pending" &&
              card.parked === 1 &&
              card.status === null &&
              row.goalState === "waiting_approval" &&
              row.eventState === "pending",
          );
          expiry = Math.min(expiry, card.expires, Number(row.deadline));
          checkExpiry(expiry);
          pending = { ...card, text };
        }
      }
      requireState(pending || row.eventState === "done");
      await verifySealedStep(join(dir, `${session}.sqlite`), session, row, pending);
      names.delete(`${name}-wal`);
      names.delete(`${name}-shm`);
      mappings.push({ name, event, root: Number(row.root), from: String(row.fileId) });
    }
    // Reuse the delivery proof on the same immutable snapshot. Each Pi file
    // above was verified before looking up its settled records here.
    const verified = new Map(steps.map((step) => [step.event, step]));
    const store = {
      db,
      session,
      approvals: book,
      authorized: () => true,
      write: () => {
        throw Error("offline");
      },
      verifyOriginal(row: Record<string, unknown>) {
        const step = verified.get(String(row.event));
        requireState(
          step?.eventState === "done" &&
            step.fileId === row.fileId &&
            step.submission === row.submission &&
            step.digest === row.digest,
        );
      },
    };
    const proofs = prepareViews(store, null, false);
    for (const item of db.prepare("SELECT id FROM goal").all()) {
      const goal = getGoal(db, String(item.id));
      requireState(goal);
      const view = goalView(store, goal, proofs.get(goal.id));
      requireState("integrity" in view && view.integrity);
      if (goal.state === "completed") requireState(view.delivery === "delivered" && view.answer);
      else
        requireState(
          goal.state === "waiting_approval" && view.steps.at(-1)?.decision === "pending",
        );
    }
    requireState(names.size === 0);
    const observed = Number(
      db.prepare("SELECT observed FROM installation WHERE id=1").get()?.observed,
    );
    return {
      mappings,
      expiry,
      observed,
      keyVersions: Object.keys(objects.identifiers).sort(),
      schema: version(db),
    };
  } finally {
    db.close();
  }
}

export type Action = "seal" | "prepare" | "activate" | "abort" | "status";
export async function migrateDelivery(
  config: Config & { backup: string },
  expected: string,
  action: Action,
  to: string,
  operation: string,
  checkpoint?: (phase: string) => void,
) {
  const { dir, host, backup } = config;
  requireState(host && config.keys && /^[a-zA-Z0-9_-]{12,64}$/.test(operation));
  for (const path of [host, dir, to]) separate(backup, path);
  separate(host, dir);
  separate(host, to);
  separate(dir, to);
  const log = journal(host);
  const locks: DatabaseSync[] = [];
  function lock(path: string) {
    const db = locked(path);
    locks.push(db);
    return db;
  }
  try {
    const row = log.last;
    const move = { from: dir, to, backup, originalPin: expected };
    if (action !== "seal") requireState(JSON.stringify(row?.move) === JSON.stringify(move));
    if (action === "status") {
      requireState(row?.operation === operation);
      const loc = row.active;
      requireState(loc.dir === dir || loc.dir === to);
      const gate = lock(join(loc.dir, "delivery-host.db"));
      requireState(
        loc.files === identity(loc.dir, loc.session) &&
          (version(gate) === (row.phase === "active" ? loc.generation : 0) ||
            (row.phase === "sealing" && version(gate) === loc.generation)),
      );
      const files = new Set(readdirSync(loc.dir));
      for (const suffix of ["-wal", "-shm", "-journal"])
        requireState(!files.has(`control.db${suffix}`));
      const db = new DatabaseSync(
        `${pathToFileURL(join(loc.dir, "control.db")).href}?immutable=1`,
        { readOnly: true },
      );
      try {
        validate(db, loc);
        checkKeyRing(db, vault(loc.dir, config.keys).identifiers, false);
        requireState(
          db
            .prepare("SELECT 1 FROM binding WHERE session=? AND verifier=?")
            .get(loc.session, hash(config.token)),
        );
      } finally {
        db.close();
      }
      return {
        phase: row.phase,
        destination: loc.dir === to ? "target" : "source",
        generation: loc.generation,
        pin: row.phase === "active" ? pin(log.owner, loc) : undefined,
      };
    }
    requireState(
      row &&
        row.active.dir === dir &&
        pin(log.owner, row.active) === expected &&
        identity(dir, row.active.session) === row.active.files,
    );
    const active = row.active;
    // Keep the same phase and active instance. Persist the exact observation
    // before reporting expiry, including a rejection at the final cutover.
    const checkExpiry = (deadline: number) => {
      const at = Date.now();
      requireState(Number.isSafeInteger(at) && !Number.isNaN(deadline));
      if (action !== "abort" && at >= deadline) {
        log.publish(row, at);
        throw Error("expired approval");
      }
      return at;
    };
    const lease = lock(join(dir, "delivery-host.db"));
    const sessionLock = join(dir, `${active.session}.lock.db`);
    requireState(version(lock(sessionLock)) === 1);
    if (action === "seal") {
      requireState(
        row.phase === "active" &&
          version(lease) === active.generation &&
          readdirSync(to).length === 0,
      );
      const target = root(to),
        archive = root(backup);
      requireState(!readdirSync(backup).length);
      requireState(!log.used(operation));
      const before = fingerprint(dir);
      const { observed, keyVersions, schema } = await inspect(config, active, checkExpiry);
      requireState(before === fingerprint(dir));
      // Publish maintenance before touching any lease or backup. An interrupted
      // backup is never a selectable snapshot, even if all files happen to exist.
      log.publish({ phase: "sealing", active, operation, move });
      lease.exec("PRAGMA user_version=0;COMMIT");
      syncFiles(dir);
      const sourceDigest = fingerprint(dir),
        files = payload(dir);
      for (const path of [to, backup]) {
        copyFileSync(
          join(dir, "delivery-host.db"),
          join(path, "delivery-host.db"),
          constants.COPYFILE_EXCL,
        );
        syncFiles(path);
      }
      for (const item of files) {
        if (item.name === "delivery-host.db") continue;
        copyFileSync(join(dir, item.name), join(backup, item.name), constants.COPYFILE_EXCL);
        checkpoint?.("backup");
      }
      syncFiles(backup);
      matches(backup, files);
      requireState(
        root(backup) === archive && root(to) === target && sourceDigest === fingerprint(dir),
      );
      const snapshot = {
        path: backup,
        root: archive,
        digest: fingerprint(backup),
        files,
        observed,
        keyVersions,
        schema,
      };
      const copy = {
        backup: snapshot,
        to,
        root: target,
        reservation: fingerprint(to),
        sourceDigest,
      };
      const sealing = journal(host);
      try {
        requireState(
          sealing.owner === log.owner &&
            sealing.last?.phase === "sealing" &&
            sealing.last.operation === operation,
        );
        sealing.publish({ phase: "sealed", active, operation, move, copy });
      } finally {
        sealing.close();
      }
      checkpoint?.("sealed");
      return { phase: "sealed" };
    }
    const copy = row.copy;
    requireState(
      copy &&
        row.operation === operation &&
        row.phase !== "active" &&
        copy.to === to &&
        root(to) === copy.root,
    );
    requireState(version(lease) === 0 && fingerprint(dir) === copy.sourceDigest);
    const checkBackup = () => {
      requireState(
        copy.backup.path === backup &&
          copy.backup.root === root(backup) &&
          fingerprint(backup) === copy.backup.digest,
      );
      matches(backup, copy.backup.files);
    };
    checkBackup();
    const { mappings, expiry } = await inspect(config, active, checkExpiry);
    if (action === "prepare") {
      requireState(row.phase === "sealed" && fingerprint(to) === copy.reservation);
      const list = copy.backup.files;
      for (const item of list) {
        if (item.name === "delivery-host.db") continue;
        const path = join(to, item.name);
        copyFileSync(join(backup, item.name), path, constants.COPYFILE_EXCL);
        checkpoint?.("copying");
      }
      matches(to, list);
      requireState(root(to) === copy.root);
      const next = {
        ...active,
        dir: to,
        files: identity(to, active.session),
        generation: log.seq + 1,
      };
      const candidate = lock(join(to, "delivery-host.db"));
      candidate.exec(`PRAGMA user_version=${next.generation};COMMIT`);
      const db = new DatabaseSync(`${pathToFileURL(join(to, "control.db")).href}?mode=rw`);
      const receipts: string[] = [];
      try {
        db.exec("PRAGMA synchronous=FULL");
        transaction(db, () => {
          validate(db, active);
          db.exec(`CREATE TRIGGER IF NOT EXISTS preserve_move BEFORE DELETE ON audit
            WHEN OLD.kind GLOB 'migration:*' BEGIN SELECT RAISE(ABORT,'immutable receipt'); END;
            CREATE TRIGGER IF NOT EXISTS freeze_move BEFORE UPDATE ON audit
            WHEN OLD.kind GLOB 'migration:*' BEGIN SELECT RAISE(ABORT,'immutable receipt'); END;`);
          for (const m of mappings) {
            const into = file(join(to, m.name));
            const receipt = JSON.stringify([
              operation,
              next.generation,
              m.event,
              m.from,
              into,
              m.root,
              copy.sourceDigest,
            ]);
            receipts.push(receipt);
            requireState(
              db
                .prepare(
                  "UPDATE goal_step SET fileId=? WHERE event=? AND root=? AND fileId=? AND phase='mapped'",
                )
                .run(into, m.event, m.root, m.from).changes === 1,
            );
            requireState(
              db
                .prepare("INSERT INTO audit(event,actor,kind,at) VALUES(?,'system',?,?)")
                .run(m.event, `migration:${hash(receipt)}:${receipt}`, Date.now()).changes === 1,
            );
          }
          db.exec(`PRAGMA application_id=${next.generation}`);
          checkpoint?.("mapping");
        });
      } finally {
        db.close();
      }
      checkpoint?.("committed");
      syncFiles(to);
      const targetDigest = fingerprint(to);
      await inspect(config, next, checkExpiry);
      requireState(fingerprint(dir) === copy.sourceDigest && fingerprint(to) === targetDigest);
      checkBackup();
      log.publish({
        phase: "prepared",
        active,
        operation,
        move,
        copy: { ...copy, next, targetDigest, mappings: receipts },
      });
      checkpoint?.("prepared");
      return { phase: "prepared" };
    }
    requireState(action === "activate" || action === "abort");
    if (row.phase === "prepared") {
      const next = copy.next;
      requireState(next && copy.targetDigest === fingerprint(to));
      requireState(version(lock(join(to, "delivery-host.db"))) === next.generation);
      requireState(version(lock(join(to, `${active.session}.lock.db`))) === 1);
      await inspect(config, next, checkExpiry);
      requireState(fingerprint(to) === copy.targetDigest);
    } else requireState(action === "abort" && fingerprint(to) === copy.reservation);
    requireState(
      fingerprint(dir) === copy.sourceDigest && identity(dir, active.session) === active.files,
    );
    checkBackup();
    const chosen = action === "abort" ? active : copy.next;
    requireState(chosen);
    if (action === "abort") lease.exec(`PRAGMA user_version=${active.generation};COMMIT`);
    checkpoint?.("switching");
    const at = checkExpiry(expiry);
    log.publish({ phase: "active", active: chosen, operation, move }, at);
    checkpoint?.("activated");
    return { phase: "active", pin: pin(log.owner, chosen) };
  } finally {
    for (const db of locks.reverse()) db.close();
    log.close();
  }
}
