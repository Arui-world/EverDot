import { randomUUID } from "node:crypto";
import { deadline, decide } from "../../core/src/approval.js";
import {
  devicePolicy,
  deviceTask,
  deviceMessage,
  deviceId,
  type DeviceTask,
  type DevicePermit,
} from "../../core/src/device.js";
import { hash } from "../../evidence/src/vault.js";
import { checkedCapture, type CaptureProof } from "../../evidence/src/device.js";
import { verifyDevice, verifyReceipt, type ApplicationRecord } from "../../runtime/src/device.js";
import { deviceContext, pairing, type DeviceStore } from "./device-pairing.js";
import { live, stopGoal, sameGrant } from "./goals.js";
import { consumer, queueBlocked } from "./inbox.js";
import { acquireWriter } from "./writer.js";
import { dispatch } from "./outbox.js";

type Call = {
  goal: string;
  event: string;
  operation: string;
  authority: number;
  request: string;
  pairing: number;
  device: string;
  digest: string;
  secret: string;
  expires: number;
  approved: number;
  revoked: number;
  connection: string | null;
  lease: number | null;
  deadline: number | null;
  redeemed: number;
  status: string;
  proof: string | null;
  revision: number;
  state: string;
  generation: number;
};
type Finality = { record: ApplicationRecord; capture?: CaptureProof };
type Lookup = (operation: string) => Finality | undefined;
const answer = "设备操作已核验";
const select = `SELECT c.*,g.revision,g.state,g.generation FROM device_call c JOIN goal g ON g.id=c.goal`;

// Internal worker API. The independent, read-only lookup belongs to the host, never the caller.
export function devices(store: DeviceStore, lookup: Lookup, clock = Date.now) {
  const ctx = deviceContext(store, clock);
  const { db, tx, peer, owner, dot, session, chat, authority } = ctx;
  const link = pairing(ctx);
  if (db.prepare("SELECT mode FROM installation").get()?.mode !== devicePolicy)
    throw Error("wrong instance");
  function get(id: string) {
    const c = db.prepare(`${select} WHERE c.goal=? AND c.authority=?`).get(id, authority) as
      | Call
      | undefined;
    if (!c || !sameGrant(db, c.event)) throw Error("unknown goal");
    return c;
  }
  function ref(c: Pick<Call, "event" | "goal" | "device" | "digest" | "operation">) {
    return {
      session,
      dot,
      event: c.event,
      id: c.goal,
      effectKey: c.operation,
      target: c.device,
      digest: c.digest,
    };
  }
  function message(goal: string, event: string, operation: string, a: DeviceTask) {
    return JSON.stringify([
      devicePolicy,
      owner,
      dot,
      session,
      authority,
      goal,
      event,
      operation,
      a,
    ]);
  }
  function task(c: Call) {
    const plain = store.objects.open("intent", ref(c), c.secret);
    const a = deviceTask(JSON.parse(plain).at(-1));
    if (
      hash(plain) !== c.digest ||
      plain !== message(c.goal, c.event, c.operation, a) ||
      a.device !== c.device ||
      a.pairing !== c.pairing ||
      a.expires !== c.expires
    )
      throw Error("intent changed");
    return a;
  }
  function active(c: Call, now: number) {
    const d = peer(c.device);
    return (
      !c.revoked &&
      d?.authority === authority &&
      d.pairing === c.pairing &&
      now < c.expires &&
      c.generation === 1 &&
      !["stopped", "cancelled"].includes(c.state)
    );
  }
  function audit(event: string, kind: string, now: number) {
    db.prepare("INSERT INTO audit(event,actor,kind,at) VALUES(?,'system',?,?)").run(
      event,
      kind,
      now,
    );
  }
  function expire(now: number) {
    for (const row of db
      .prepare(
        "SELECT goal FROM device_call WHERE expires<=? AND revoked=0 AND status IN ('ready','unknown')",
      )
      .all(now))
      stopGoal(db, String(row.goal), "expired", now);
  }
  function create(value: DeviceTask) {
    const a = deviceTask(value);
    return tx((now) => {
      const requestHash = hash(JSON.stringify(a));
      const old = db
        .prepare("SELECT goal,requestHash FROM device_call WHERE authority=? AND request=?")
        .get(authority, a.key);
      if (old) {
        if (old.requestHash !== requestHash) throw Error("request conflict");
        return String(old.goal);
      }
      const d = peer(a.device);
      if (
        !d ||
        d.authority !== authority ||
        d.pairing !== a.pairing ||
        a.expires <= now ||
        a.expires > deadline(now, now)
      )
        throw Error("invalid grant");
      const goal = randomUUID(),
        operation = randomUUID(),
        event = randomUUID();
      const plain = message(goal, event, operation, a),
        digest = hash(plain);
      const secret = store.objects.seal(
        "intent",
        ref({ event, goal, device: a.device, digest, operation }),
        plain,
      );
      const spec = JSON.stringify({ result: "device", count: 1, maxRuns: 1, maxCostMicroCny: 0 });
      db.prepare(`INSERT INTO goal(id,session,principal,dot,chat,authority,spec,created,changed,state)
 VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
        goal,
        session,
        owner,
        dot,
        chat,
        authority,
        spec,
        now,
        now,
        a.action === "write" ? "waiting_approval" : "waiting_device",
      );
      db.prepare("INSERT INTO event(id,box,client_key,input,created) VALUES(?,1,?,?,?)").run(
        event,
        `device/${operation}`,
        digest,
        now,
      );
      db.prepare("INSERT INTO goal_step(event,goal,ordinal,due,deadline) VALUES(?,?,1,?,?)").run(
        event,
        goal,
        now,
        a.expires,
      );
      db.prepare(`INSERT INTO device_call(event,goal,operation,device,pairing,authority,request,requestHash,digest,secret,expires,approved)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        event,
        goal,
        operation,
        a.device,
        a.pairing,
        authority,
        a.key,
        requestHash,
        digest,
        secret,
        a.expires,
        Number(a.action !== "write"),
      );
      audit(event, "device_created", now);
      if (a.action !== "write") matchWaiting(now, a.device, d.connection);
      return goal;
    });
  }
  function view(goal: string) {
    return tx((now) => {
      expire(now);
      return describe(goal, now);
    });
  }
  function describe(goal: string, now: number) {
    const c = get(goal);
    return {
      goal,
      dot,
      requestKey: c.request,
      device: c.device,
      operation: c.operation,
      revoked: !!c.revoked,
      delivered: !!db.prepare("SELECT 1 FROM visible WHERE event=?").get(c.event),
      revision: c.revision,
      state: c.state,
      effect: c.status,
      digest: c.digest,
      ...(active(c, now) && !c.approved && c.state === "waiting_approval" ? { card: task(c) } : {}),
    };
  }
  function change(
    goal: string,
    revision: number,
    action: "cancel" | "approve" | "deny" | "revoke",
    digest: string,
    key?: string,
  ) {
    return tx((now) => {
      const payload = JSON.stringify([goal, revision, action, digest]);
      if (key !== undefined) {
        if (!deviceId(key)) throw Error("invalid command");
        const old = db
          .prepare("SELECT payload FROM goal_command WHERE authority=? AND kind='device' AND key=?")
          .get(authority, key);
        if (old) {
          if (old.payload !== payload) throw Error("command conflict");
          return;
        }
      }
      const c = get(goal);
      if (c.revision !== revision || c.digest !== digest || c.revoked)
        throw Error("stale decision");
      if (action === "cancel" || action === "revoke") {
        if (c.state === "completed" && action === "cancel") throw Error("completed");
        stopGoal(db, goal, action === "cancel" ? "cancelled" : "revoked", now);
        db.prepare("UPDATE device_call SET revoked=1 WHERE goal=?").run(goal);
        if (c.state === "completed")
          db.prepare("UPDATE goal SET revision=revision+1,changed=? WHERE id=?").run(now, goal);
      } else {
        if (
          !active(c, now) ||
          c.state !== "waiting_approval" ||
          c.approved ||
          task(c).action !== "write"
        )
          throw Error("not pending");
        const decision = decide("pending", action);
        if (decision === "denied") stopGoal(db, goal, "denied", now);
        else if (decision === "approved") {
          db.prepare("UPDATE device_call SET approved=1 WHERE goal=?").run(goal);
          db.prepare(
            "UPDATE goal SET state='waiting_device',revision=revision+1,changed=? WHERE id=?",
          ).run(now, goal);
          matchWaiting(now, c.device, peer(c.device)?.connection);
        } else throw Error("invalid decision");
      }
      audit(c.event, `device_${action}`, now);
      if (key !== undefined)
        db.prepare("INSERT INTO goal_command VALUES(?,'device',?,?,?,?,?)").run(
          authority,
          key,
          payload,
          goal,
          get(goal).revision,
          now,
        );
    });
  }
  function matchWaiting(now: number, device: string, connection: string | null | undefined) {
    if (!connection || !link.online(device, connection) || queueBlocked(db)) return false;
    return (
      db
        .prepare(`UPDATE goal SET state='ready',revision=revision+1,changed=?
      WHERE state='waiting_device' AND authority=? AND generation=1 AND runs<=1 AND proposals=0
      AND id IN (SELECT c.goal FROM device_call c JOIN device d ON d.id=c.device
        WHERE c.device=? AND c.pairing=d.pairing AND c.authority=d.authority AND c.expires>?
        AND c.approved=1 AND c.revoked=0 AND c.status='ready')`)
        .run(now, authority, device, now).changes !== 0
    );
  }
  function wake(device: string, connection: string) {
    return tx((now) => {
      expire(now);
      return matchWaiting(now, device, connection);
    });
  }
  function permit(c: Call): DevicePermit {
    if (c.connection === null || c.lease === null || c.deadline === null)
      throw Error("not dispatched");
    return {
      owner,
      dot,
      session,
      authority,
      goal: c.goal,
      event: c.event,
      operation: c.operation,
      digest: c.digest,
      connection: c.connection,
      lease: c.lease,
      deadline: c.deadline,
      task: task(c),
    };
  }
  // A wake is only a hint. A different connection may have committed the approval,
  // or the only online notification may have arrived while an effect was unknown.
  function reserve() {
    tx((now) => {
      expire(now);
      if (queueBlocked(db)) return;
      for (const row of db
        .prepare(`SELECT id,connection FROM device WHERE authority=? AND connection IS NOT NULL`)
        .all(authority))
        matchWaiting(now, String(row.id), String(row.connection));
    });
    const worker = consumer(store, clock);
    const job = worker.claim();
    if (!job) return null;
    const writer = acquireWriter(store, worker, job);
    if (!writer) {
      worker.settle(job, "pending", null, () => {});
      return null;
    }
    try {
      const goal = job.goal?.id;
      if (!goal) throw Error("wrong event");
      const current = get(goal);
      const connection = peer(current.device)?.connection;
      if (!connection || !link.online(current.device, connection)) {
        worker.settle(job, "pending", null, () => {
          writer.check();
          db.prepare(
            "UPDATE goal SET state='waiting_device',changed=?,revision=revision+1 WHERE id=? AND state='running'",
          ).run(clock(), goal);
        });
        return null;
      }
      let result: DevicePermit | null = null;
      const ok = worker.settle(job, "review", "device_unknown", () => {
        writer.check();
        const now = clock(),
          c = get(goal);
        if (
          c.event !== job.id ||
          !live(db, job, now) ||
          !active(c, now) ||
          !c.approved ||
          c.status !== "ready" ||
          !link.online(c.device, connection) ||
          queueBlocked(db)
        )
          throw Error("stale dispatch");
        const row = db
          .prepare("UPDATE device SET lease=lease+1 WHERE id=? AND connection=? RETURNING lease")
          .get(c.device, connection);
        if (typeof row?.lease !== "number") throw Error("disconnected");
        db.prepare(
          `UPDATE device_call SET status='unknown',connection=?,lease=?,deadline=? WHERE goal=?`,
        ).run(connection, row.lease, Math.min(c.expires, now + 15000), goal);
        if (
          db
            .prepare(
              "UPDATE goal SET proposals=1,changed=?,revision=revision+1 WHERE id=? AND proposals=0 AND runs=1",
            )
            .run(now, goal).changes !== 1
        )
          throw Error("device budget exhausted");
        audit(c.event, "device_dispatched", now);
        result = permit(get(goal));
      });
      return ok ? result : null;
    } finally {
      writer.release();
    }
  }
  function redeem(goal: string, connection: string, signature: string) {
    return tx((now) => {
      const c = get(goal),
        d = peer(c.device);
      if (
        !active(c, now) ||
        !d ||
        !c.approved ||
        c.redeemed ||
        c.status !== "unknown" ||
        c.state !== "running" ||
        c.connection !== connection ||
        !link.online(c.device, connection) ||
        d.lease !== c.lease ||
        !c.deadline ||
        c.deadline <= now ||
        !verifyDevice(d.publicKey, deviceMessage("redeem", permit(c), ""), signature)
      )
        return false;
      db.prepare("UPDATE device_call SET redeemed=1 WHERE goal=?").run(goal);
      audit(c.event, "device_redeemed", now);
      return true;
    });
  }
  function reconcile(goal: string, signature: string, rgba?: Uint8Array) {
    const before = tx(() => get(goal));
    if (before.status !== "unknown" || !before.redeemed) return false;
    // No external lookup inside the SQLite write transaction.
    const evidence = lookup(before.operation);
    if (!evidence) return false;
    const p = permit(before);
    const capture =
      p.task.action === "capture" ? checkedCapture(p, evidence.capture, rgba) : undefined;
    return tx((now) => {
      expire(now);
      const c = get(goal),
        d = peer(c.device);
      if (
        c.status !== "unknown" ||
        !c.redeemed ||
        !d ||
        d.pairing !== c.pairing ||
        d.authority !== authority ||
        JSON.stringify(permit(c)) !== JSON.stringify(p)
      )
        return false;
      const effect = verifyReceipt(p, d.publicKey, signature, evidence.record);
      if (!effect || (capture && capture.digest !== evidence.record.content)) return false;
      const deliver = active(c, now) && c.state === "running" && c.approved;
      const proof = store.objects.seal(
        "result",
        ref(c),
        JSON.stringify({
          signature,
          effect,
          record: evidence.record,
          ...(deliver && capture ? { capture: evidence.capture, bytes: capture.bytes } : {}),
        }),
      );
      db.prepare("UPDATE device_call SET status='confirmed',proof=? WHERE goal=?").run(proof, goal);
      audit(c.event, "device_confirmed", now);
      if (
        db
          .prepare("UPDATE event SET state=?,error=? WHERE id=? AND state='review'")
          .run(deliver ? "done" : "failed", deliver ? null : "inactive", c.event).changes !== 1
      )
        throw Error("lost event");
      if (deliver) {
        db.prepare(
          "UPDATE goal SET state='completed',revision=revision+1,changed=? WHERE id=?",
        ).run(now, goal);
        db.prepare("INSERT INTO outbox(event,session,answer,created) VALUES(?,?,?,?)").run(
          c.event,
          session,
          answer,
          now,
        );
        db.prepare("INSERT INTO goal_delivery VALUES(?,?,?,?,?)").run(
          c.event,
          goal,
          authority,
          effect,
          hash(JSON.stringify([answer, effect])),
        );
      }
      return true;
    });
  }
  function verified(c: Call, now: number) {
    if (
      !active(c, now) ||
      c.state !== "completed" ||
      c.status !== "confirmed" ||
      !c.proof ||
      !c.redeemed
    )
      throw Error("not available");
    const proof = JSON.parse(store.objects.open("result", ref(c), c.proof));
    const p = permit(c);
    const effect = verifyReceipt(p, peer(c.device)?.publicKey ?? "", proof.signature, proof.record);
    if (!effect || effect !== proof.effect) throw Error("invalid proof");
    let image: string | undefined;
    if (p.task.action === "capture") {
      const capture = checkedCapture(p, proof.capture, Buffer.from(proof.bytes, "base64"));
      if (capture.digest !== proof.record.content) throw Error("invalid image");
      image = capture.bytes;
    }
    return { effect, image };
  }
  function readCapture(goal: string, operation: string) {
    return tx((now) => {
      const c = get(goal);
      if (c.operation !== operation) throw Error("wrong scope");
      const image = verified(c, now).image;
      if (!image) throw Error("not a capture");
      audit(c.event, "device_capture_read", now);
      return image;
    });
  }
  function canDeliver(event: string) {
    const row = db
      .prepare("SELECT * FROM goal_delivery d JOIN outbox o ON d.event=o.event WHERE d.event=?")
      .get(event);
    if (!row || row.authority !== authority || row.answer !== answer) return false;
    const c = get(String(row.goal));
    const now = clock();
    if (
      !db.isTransaction ||
      !Number.isSafeInteger(now) ||
      db.prepare("UPDATE installation SET observed=? WHERE id=1 AND observed<=?").run(now, now)
        .changes !== 1
    )
      return false;
    const { effect } = verified(c, now);
    return (
      c.event === event &&
      row.manifest === effect &&
      row.digest === hash(JSON.stringify([answer, effect]))
    );
  }
  return {
    ...link,
    // A session-bound GET must not stop or advance a Goal on the reader's behalf.
    inspect: () =>
      tx((now) =>
        db
          .prepare("SELECT goal FROM device_call WHERE authority=? ORDER BY rowid DESC")
          .all(authority)
          .map((r) => describe(String(r.goal), now)),
      ),
    list: () =>
      tx(() =>
        db
          .prepare("SELECT goal FROM device_call WHERE authority=? ORDER BY rowid DESC")
          .all(authority)
          .map((r) => String(r.goal)),
      ).map(view),
    create,
    change,
    view,
    wake,
    reserve,
    redeem,
    reconcile,
    readCapture,
    deliver: () => dispatch({ ...store, deviceDelivery: canDeliver }),
  };
}
