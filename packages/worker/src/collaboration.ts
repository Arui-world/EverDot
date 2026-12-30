import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Command } from "../../core/src/collaboration.js";
import { compare } from "../../core/src/skills.js";
import { hash, type Vault } from "../../evidence/src/vault.js";
import { capabilities } from "../../runtime/src/capabilities.js";
import { exchange, inventory } from "../../runtime/src/team-mcp.js";
import { bounded, project, type RecordPart } from "../../memory/src/audience.js";
import { localTurn } from "../../runtime/src/collaboration.js";
import { withSessionLock } from "./writer.js";
import { imAdapter, type Binding, type VerifiedMessage } from "../../channels/src/im.js";

type Work = {
  id: string;
  room: string;
  session: string;
  actor: string;
  epoch: string;
  generation: number;
  revision: number;
  state: string;
  writer: string | null;
  claimUntil: number;
  deadline: number;
  checked: number;
  cap: number;
  spent: number;
  steps: number;
  lease: number | null;
};
type Access = { epoch: string; generation: number; session: string };
export class Conflict extends Error {}
function requireState(value: unknown): asserts value {
  if (!value) throw new Conflict();
}
export function collaboration(
  db: DatabaseSync,
  dir: string,
  write: <T>(fn: () => T) => T,
  teamVersion: () => number,
  vault: Vault,
  clock = Date.now,
) {
  const capability = capabilities(db, write, teamVersion, dir);
  const routes = imAdapter(db, () => null);
  function toolScope(room: string) {
    const row = db.prepare("SELECT epoch,tools FROM room_policy WHERE room=?").get(room);
    return row
      ? { enabled: !!row.tools, version: String(row.epoch) }
      : { enabled: true, version: "initial" };
  }
  function origin(goal: string) {
    return db.prepare("SELECT message,epoch FROM im_goal WHERE goal=?").get(goal);
  }
  const ref = (w: Work, event: string, digest: string) => ({
    id: event,
    event,
    dot: w.actor,
    session: w.session,
    effectKey: w.id,
    target: "mcp",
    digest,
  });
  function reveal(w: Work, card: Record<string, unknown>) {
    return vault.open("intent", ref(w, String(card.id), String(card.digest)), String(card.body));
  }
  function pending(w: Work, actor: string) {
    const card = db
      .prepare(
        "SELECT id,digest,body,expires FROM proposal WHERE goal=? AND actor=? AND state='pending' AND expires>?",
      )
      .get(w.id, actor, clock());
    if (card) return { ...card, body: reveal(w, card) };
  }
  const get = (goal: string) =>
    db.prepare("SELECT * FROM work WHERE id=?").get(goal) as Work | undefined;
  function access(room: string, actor: string) {
    return (
      room === actor
        ? db
            .prepare(
              "SELECT id AS epoch,1 AS generation,private_session AS session FROM dot WHERE enabled=1 AND id=?",
            )
            .get(actor)
        : db
            .prepare(
              "SELECT epoch,generation,session FROM room JOIN membership ON membership.room=room.id JOIN dot ON dot.id=membership.dot WHERE room.id=? AND dot.id=? AND enabled=1 AND removed IS NULL",
            )
            .get(room, actor)
    ) as Access | undefined;
  }
  function current(w: Work) {
    const a = access(w.room, w.actor);
    const link = origin(w.id);
    if (
      link &&
      !db
        .prepare(
          "SELECT 1 FROM im_link l JOIN im_binding b ON l.epoch=b.epoch WHERE l.epoch=? AND l.enabled=1 AND l.generation=? AND l.room=?",
        )
        .get(String(link.epoch), w.generation, w.room)
    )
      return false;
    return a && a.epoch === w.epoch && a.session === w.session && a.generation === w.generation;
  }
  function history(room: string, actor: string, generation: number, through?: string) {
    const rows = db
      .prepare(
        `SELECT t.id,t.room,t.actor,t.generation,t.kind,t.text,t.sources FROM transcript t JOIN work w ON w.id=t.goal
        WHERE t.room=? AND t.generation=? AND (? IS NULL OR w.seq<=(SELECT seq FROM work WHERE id=?))
        AND (t.kind!='excerpt' OR EXISTS(SELECT 1 FROM transcript original WHERE original.id=t.origin AND original.kind='observation' AND original.room=t.room AND instr(original.text,t.text)>0))
        ORDER BY t.seq`,
      )
      .all(room, generation, through ?? null, through ?? null);
    return project(
      rows.map((r) => ({ ...r, sources: JSON.parse(String(r.sources)) }) as RecordPart),
      room,
      generation,
      actor,
    );
  }
  function freezeLimits(
    room: string,
    actor: string,
    cap: number,
    requested: Record<string, number>,
  ) {
    const members =
      room === actor
        ? [actor]
        : db
            .prepare("SELECT dot FROM membership WHERE room=? AND removed IS NULL")
            .all(room)
            .map((r) => String(r.dot));
    const limits: Record<string, number> = Object.fromEntries(
      members.map((id) => [id, room === actor ? cap : 0]),
    );
    for (const [id, limit] of Object.entries(requested)) {
      requireState(
        Object.hasOwn(limits, id) && Number.isSafeInteger(limit) && limit >= 0 && limit <= cap,
      );
      limits[id] = limit;
    }
    return limits;
  }
  function allowance(goal: string, actor: string) {
    return db
      .prepare("SELECT cap AS actorCap,spent AS actorSpent FROM allowance WHERE goal=? AND actor=?")
      .get(goal, actor);
  }
  function show(room: string, actor: string) {
    return write(() => {
      teamVersion();
      const a = access(room, actor);
      requireState(a);
      const goals = (
        db
          .prepare("SELECT * FROM work WHERE room=? AND generation=? ORDER BY seq")
          .all(room, a.generation) as Work[]
      ).filter(current);
      return {
        generation: a.generation,
        records: history(room, actor, a.generation),
        goals: goals.map((w) => ({
          id: w.id,
          actor: w.actor,
          version: w.revision,
          state: w.state,
          deadline: w.deadline,
          claimUntil: w.claimUntil,
          steps: w.steps,
          spent: w.spent,
          cap: w.cap,
          ...allowance(w.id, w.actor),
          im: !!origin(w.id),
          events: db
            .prepare("SELECT action,actor,at,payload FROM work_event WHERE goal=? ORDER BY seq")
            .all(w.id),
          card: pending(w, actor),
          delivery: db.prepare("SELECT state FROM delivery WHERE goal=?").get(w.id),
        })),
      };
    });
  }
  function append(
    w: Work,
    id: string,
    kind: string,
    text: string,
    sources: string[] = [],
    origin: string | null = null,
  ) {
    db.prepare(
      "INSERT INTO transcript(id,goal,room,generation,actor,kind,text,sources,origin) VALUES(?,?,?,?,?,?,?,?,?)",
    ).run(id, w.id, w.room, w.generation, w.actor, kind, text, JSON.stringify(sources), origin);
  }
  function apply(c: Command) {
    const team = teamVersion(),
      now = clock(),
      event = randomUUID();
    const scope = c.action === "send" ? JSON.stringify([c.room, c.actor]) : c.goal;
    const digest = hash(JSON.stringify(c));
    const old = db
      .prepare("SELECT goal,revision,digest FROM work_event WHERE scope=? AND key=?")
      .get(scope, c.key);
    if (old) {
      const prior = get(String(old.goal));
      requireState(old.digest === digest && prior && current(prior));
      return { id: prior.id, version: old.revision, duplicate: true };
    }
    const id = c.action === "send" ? randomUUID() : c.goal;
    let details: unknown = {};
    if (c.action === "send") {
      const a = access(c.room, c.actor);
      requireState(a && team === c.version);
      db.prepare(
        "INSERT INTO work(id,session,room,generation,actor,epoch,state,revision,created,deadline,claimUntil,cap,checked) VALUES(?,?,?,?,?,?,'ready',1,?,?,?,?,?)",
      ).run(
        id,
        a.session,
        c.room,
        a.generation,
        c.actor,
        a.epoch,
        now,
        now + 1800000,
        now + 300000,
        c.cap,
        now,
      );
      const limits = freezeLimits(c.room, c.actor, c.cap, c.limits ?? {});
      const insert = db.prepare("INSERT INTO allowance(goal,actor,cap) VALUES(?,?,?)");
      for (const [actor, cap] of Object.entries(limits)) insert.run(id, actor, cap);
      const w = get(id);
      requireState(w);
      append(w, event, "observation", c.text);
      details = { cap: c.cap, limits, epoch: a.epoch, source: event };
    } else {
      const w = get(id);
      requireState(
        w &&
          current(w) &&
          w.revision === c.version &&
          w.checked <= now &&
          w.state !== "cancelled" &&
          w.state !== "done",
      );
      const atRisk = db.prepare("SELECT 1 FROM delivery WHERE goal=?").get(id);
      requireState(!atRisk && (now < w.deadline || c.action === "cancel"));
      let state = w.state,
        actor = w.actor,
        epoch = w.epoch,
        until = w.claimUntil;
      switch (c.action) {
        case "publish": {
          requireState(w.room !== w.actor && state === "answered");
          const source = db
            .prepare("SELECT text FROM transcript WHERE id=? AND room=? AND kind='observation'")
            .get(c.source, w.room);
          requireState(source && String(source.text).includes(c.text));
          append(w, event, "excerpt", c.text, [], c.source);
          details = { publication: event, generation: w.generation };
          break;
        }
        case "assign":
        case "take": {
          requireState(
            w.room !== w.actor &&
              state !== "paused" &&
              (state !== "unclaimed" || c.action === "take") &&
              state !== "unknown" &&
              (c.action === "take" ? now >= until : now < until && actor !== c.actor),
          );
          const target = access(w.room, c.actor);
          requireState(target && target.generation === w.generation);
          const evidence = db
            .prepare(
              "SELECT id FROM transcript WHERE goal=? AND room=? AND generation=? AND kind!='judgment' ORDER BY seq",
            )
            .all(id, w.room, w.generation)
            .map((p) => p.id);
          requireState(evidence.length);
          db.prepare(
            "INSERT INTO allowance(goal,actor,cap) VALUES(?,?,?) ON CONFLICT DO NOTHING",
          ).run(id, c.actor, 0);
          details = {
            from: actor,
            to: c.actor,
            reason: c.text,
            previous: w.revision,
            epoch: target.epoch,
            evidence,
            steps: w.steps,
            spent: w.spent,
            remaining: w.cap - w.spent,
            cost: 0,
            reserved: 0,
            deadline: w.deadline,
            parent: db
              .prepare("SELECT id FROM work_event WHERE goal=? ORDER BY seq DESC LIMIT 1")
              .get(id)?.id,
            outstanding: db
              .prepare("SELECT id FROM request WHERE goal=? AND status='received'")
              .all(id),
            limits: db.prepare("SELECT * FROM allowance WHERE goal=?").all(id),
          };
          actor = c.actor;
          epoch = target.epoch;
          state = "offered";
          until = Math.min(now + 300000, w.deadline);
          break;
        }
        case "accept":
        case "resume":
          if (c.action === "accept") {
            const record = db
              .prepare(
                "SELECT payload FROM work_event WHERE goal=? AND revision=? AND action IN ('assign','take')",
              )
              .get(w.id, w.revision);
            requireState(record);
            const handoff = JSON.parse(String(record.payload));
            const visible = new Set(history(w.room, actor, w.generation).map((p) => p.id));
            requireState(
              handoff.to === actor &&
                handoff.epoch === epoch &&
                handoff.remaining === w.cap - w.spent &&
                handoff.steps === w.steps &&
                handoff.evidence.length &&
                handoff.evidence.every((id: string) => visible.has(id)),
            );
          }
          requireState(state === (c.action === "accept" ? "offered" : "paused") && w.steps < 12);
          if (now >= until) {
            requireState(c.action === "resume");
            if (w.room !== actor) {
              state = "unclaimed";
              break;
            }
            until = Math.min(now + 300000, w.deadline);
          }
          state = "ready";
          break;
        case "pause":
          requireState(["ready", "running", "answered", "pending", "approved"].includes(state));
          state = "paused";
          break;
        case "cancel":
          state = "cancelled";
          break;
        case "propose": {
          requireState(state === "answered" && now < until && w.spent < w.cap);
          const scope = toolScope(w.room);
          requireState(scope.enabled);
          const expires = Math.min(until, w.deadline, now + 600000);
          const link = origin(id);
          const active =
            c.tool === "reply"
              ? { target: link && routes.preview(String(link.message), c.text), epoch: link?.epoch }
              : capability.active(actor);
          requireState(active.target && active.epoch);
          const charged = db
            .prepare(
              "UPDATE allowance SET spent=spent+1 WHERE goal=? AND actor=? AND spent<cap RETURNING cap AS actorCap,spent AS actorSpent",
            )
            .get(id, actor);
          requireState(charged);
          const body = JSON.stringify({
            id,
            event,
            actor,
            epoch,
            version: w.revision + 1,
            session: w.session,
            generation: w.generation,
            cap: w.cap,
            spent: w.spent + 1,
            ...charged,
            expires,
            target: active.target,
            authorization: active.epoch,
            roomPolicy: scope.version,
            evidence: db
              .prepare("SELECT id FROM transcript WHERE goal=? AND kind!='judgment' ORDER BY seq")
              .all(w.id)
              .map((row) => row.id),
            tool: c.tool,
            text: c.text,
          });
          db.prepare("UPDATE work SET spent=spent+1 WHERE id=?").run(id);
          db.prepare("INSERT INTO proposal VALUES(?,?,?,?,?,?,'pending')").run(
            event,
            id,
            actor,
            hash(body),
            vault.seal("intent", ref(w, event, hash(body)), body),
            expires,
          );
          state = "pending";
          break;
        }
        case "approve":
        case "reject": {
          requireState(state === "pending" && now < until);
          const card = db
            .prepare(
              "SELECT * FROM proposal WHERE goal=? AND digest=? AND actor=? AND state='pending' AND expires>?",
            )
            .get(id, c.digest, actor, now);
          requireState(card && hash(reveal(w, card)) === c.digest);
          const body = JSON.parse(reveal(w, card));
          if (c.action === "approve")
            requireState(
              toolScope(w.room).enabled && body.roomPolicy === toolScope(w.room).version,
            );
          if (c.action === "approve") {
            const quota = allowance(id, actor);
            requireState(
              quota && body.actorCap === quota.actorCap && body.actorSpent === quota.actorSpent,
            );
          }
          if (c.action === "approve" && body.tool !== "reply")
            requireState(capability.active(actor).epoch === body.authorization);
          requireState(
            body.id === id &&
              body.version === w.revision &&
              body.epoch === epoch &&
              body.actor === actor &&
              body.generation === w.generation &&
              body.spent === w.spent &&
              body.expires === card.expires,
          );
          db.prepare("UPDATE proposal SET state=? WHERE id=?").run(c.action, String(card.id));
          state = c.action === "approve" ? "approved" : "answered";
          details = { digest: c.digest };
          break;
        }
      }
      if (c.action !== "propose")
        db.prepare(
          "UPDATE proposal SET state='void' WHERE goal=? AND state IN ('pending','approve') AND NOT(state='approve' AND ?='approve')",
        ).run(id, c.action);
      db.prepare(
        "UPDATE work SET state=?,actor=?,epoch=?,claimUntil=?,writer=NULL,lease=NULL,revision=revision+1,checked=? WHERE id=?",
      ).run(state, actor, epoch, until, now, id);
    }
    const updated = get(id);
    requireState(updated);
    db.prepare(
      "INSERT INTO work_event(id,scope,key,digest,goal,revision,action,actor,at,payload) VALUES(?,?,?,?,?,?,?,?,?,?)",
    ).run(
      event,
      scope,
      c.key,
      digest,
      id,
      updated.revision,
      c.action,
      updated.actor,
      now,
      JSON.stringify(details),
    );
    return { id, version: updated.revision, duplicate: false };
  }
  function change(c: Command) {
    return write(() => apply(c));
  }

  function claim() {
    return write(() => {
      teamVersion();
      const now = clock();
      for (const w of db
        .prepare("SELECT * FROM work WHERE state='running' AND lease<=?")
        .all(now) as Work[]) {
        const received = db.prepare("SELECT 1 FROM request WHERE id=?").get(w.writer);
        db.prepare(
          "UPDATE work SET state=?,revision=revision+1,writer=NULL,lease=NULL WHERE id=?",
        ).run(received ? "unknown" : "ready", w.id);
      }
      for (const w of db
        .prepare(
          "SELECT * FROM work WHERE state='ready' AND checked<=? AND claimUntil>? AND steps<12 AND NOT EXISTS(SELECT 1 FROM work busy WHERE busy.session=work.session AND busy.writer IS NOT NULL) ORDER BY seq",
        )
        .all(now, now) as Work[]) {
        if (!current(w)) continue;
        const writer = randomUUID();
        db.prepare(
          "UPDATE work SET state='running',writer=?,lease=?,revision=revision+1,checked=? WHERE id=?",
        ).run(writer, Math.min(w.claimUntil, now + 30000), now, w.id);
        return { ...w, writer, revision: w.revision + 1 };
      }
      return null;
    });
  }
  function guard(w: Work) {
    teamVersion();
    const row = get(w.id),
      now = clock();
    requireState(
      row &&
        row.state === "running" &&
        row.writer === w.writer &&
        row.revision === w.revision &&
        row.lease &&
        row.lease > now &&
        row.checked <= now &&
        current(row),
    );
  }
  function input(w: Work, accept = false) {
    guard(w);
    const source = db
      .prepare("SELECT text,id FROM transcript WHERE goal=? AND kind='observation'")
      .get(w.id);
    requireState(source);
    const items = bounded(history(w.room, w.actor, w.generation, w.id));
    const text = String(source.text);
    return {
      items,
      text,
      source: String(source.id),
      skill: capability.load(w.actor, text === "/check" && toolScope(w.room).enabled, accept),
    };
  }
  async function run() {
    const w = claim();
    if (!w) return false;
    const result = await withSessionLock(db, w.session, async () => {
      const projection = write(() => input(w));
      const raw = JSON.stringify(projection);
      const answer = await localTurn(join(dir, `${w.writer}.sqlite`), w.writer, raw, (actual) =>
        write(() => {
          requireState(actual === JSON.stringify(input(w, true)));
          requireState(
            db
              .prepare("UPDATE allowance SET steps=steps+1 WHERE goal=? AND actor=? AND steps<12")
              .run(w.id, w.actor).changes === 1,
          );
          db.prepare("UPDATE work SET steps=steps+1,checked=? WHERE id=?").run(clock(), w.id);
          db.prepare(
            "INSERT INTO request(id,goal,actor,revision,input,status) VALUES(?,?,?,?,?,'received')",
          ).run(w.writer, w.id, w.actor, w.revision, hash(actual));
          if (projection.text === "/check") {
            if (!projection.skill.detail) return "未启用证据核对能力";
            // Resolve provenance locally. An excerpt must not expose its hidden source ID.
            const lookup = db.prepare("SELECT origin FROM transcript WHERE id=?");
            const origins = new Set<string>();
            const pair = [];
            for (const item of projection.items.slice().reverse()) {
              if (item.kind === "judgment" || item.text === "/check") continue;
              const origin = item.kind === "excerpt" ? lookup.get(item.id)?.origin : item.id;
              if (typeof origin !== "string" || origins.has(origin)) continue;
              origins.add(origin);
              pair.unshift(item);
              if (pair.length === 2) break;
            }
            if (!pair[0] || !pair[1]) return "缺少两份原始观测";
            return JSON.stringify(
              compare(
                { id: pair[0].id, value: pair[0].text },
                { id: pair[1].id, value: pair[1].text },
              ),
            );
          }
          return `[local ${projection.items.filter((item) => item.kind === "observation").length}] ${projection.text}`;
        }),
      );
      write(() => {
        guard(w);
        requireState(
          db
            .prepare(
              "UPDATE request SET status='settled',submission=?,task=? WHERE id=? AND status='received'",
            )
            .run(answer.submission, answer.task, w.writer).changes === 1,
        );
        append(
          w,
          w.writer,
          "judgment",
          answer.text,
          Array.from(new Set([projection.source, ...projection.items.map((i) => i.id)])),
        );
        db.prepare(
          "UPDATE work SET state='answered',writer=NULL,lease=NULL,revision=revision+1,checked=? WHERE id=?",
        ).run(clock(), w.id);
      });
      return true;
    });
    if (!result)
      write(() => {
        guard(w);
        db.prepare("UPDATE work SET state='ready',writer=NULL,lease=NULL WHERE id=?").run(w.id);
      });
    return !!result;
  }
  function approved(w: Work) {
    teamVersion();
    const row = get(w.id),
      now = clock();
    requireState(
      row &&
        row.revision === w.revision &&
        row.state === "approved" &&
        current(row) &&
        row.checked <= now &&
        now < row.claimUntil,
    );
    const p = db
      .prepare("SELECT * FROM proposal WHERE goal=? AND actor=? AND state='approve' AND expires>?")
      .get(w.id, w.actor, now);
    requireState(p);
    const quota = allowance(w.id, w.actor);
    const raw = reveal(w, p),
      body = JSON.parse(raw);
    const link = origin(w.id);
    const c =
      body.tool === "reply"
        ? {
            epoch: link?.epoch,
            target: link && routes.preview(String(link.message), body.text),
            transport: null,
          }
        : capability.active(w.actor);
    requireState(typeof c.target === "string" && typeof c.epoch === "string");
    requireState(
      hash(raw) === p.digest &&
        toolScope(w.room).enabled &&
        body.roomPolicy === toolScope(w.room).version &&
        body.id === w.id &&
        body.actor === w.actor &&
        body.epoch === w.epoch &&
        body.version + 1 === row.revision &&
        body.session === w.session &&
        body.generation === row.generation &&
        body.authorization === c.epoch &&
        body.target === c.target &&
        body.event === p.id &&
        body.spent === w.spent &&
        body.expires === p.expires &&
        quota &&
        body.actorCap === quota.actorCap &&
        body.actorSpent === quota.actorSpent &&
        body.cap === w.cap,
    );
    return { c, body, digest: String(p.digest), event: String(p.id) };
  }
  function reconcile() {
    return write(() => {
      teamVersion();
      const rows = db
        .prepare(
          "SELECT d.goal,d.proposal,r.result,p.digest FROM delivery d JOIN sample_receipt r ON d.goal=r.goal AND d.proposal=r.proposal JOIN proposal p ON p.id=d.proposal WHERE d.state='unknown'",
        )
        .all();
      for (const r of rows) {
        const w = get(String(r.goal));
        requireState(w);
        vault.open("result", ref(w, String(r.proposal), String(r.digest)), String(r.result));
        db.prepare("UPDATE delivery SET state='confirmed',result=? WHERE goal=?").run(
          String(r.result),
          w.id,
        );
        db.prepare("UPDATE work SET state='done',revision=revision+1 WHERE id=?").run(w.id);
      }
      return rows.length;
    });
  }
  async function dispatch(send?: (exact: string) => Promise<string>) {
    reconcile();
    const w = write(() => {
      teamVersion();
      return db.prepare("SELECT * FROM work WHERE state='approved' ORDER BY seq LIMIT 1").get() as
        | Work
        | undefined;
    });
    if (!w) return false;
    try {
      const { c, body, digest, event } = write(() => approved(w));
      if (!c.transport) {
        requireState(send);
        const exact = write(() => {
          const link = origin(w.id);
          requireState(link && approved(w).digest === digest);
          const exact = routes.reserve(
            String(link.message),
            body.text,
            (value) => value === body.target,
          );
          requireState(exact);
          db.prepare("INSERT INTO delivery VALUES(?,?,'unknown',NULL)").run(w.id, event);
          db.prepare("UPDATE work SET state='unknown',revision=revision+1 WHERE id=?").run(w.id);
          return exact;
        });
        const receipt = await send(exact);
        write(() => {
          teamVersion();
          requireState(typeof receipt === "string" && receipt.trim() && receipt.length <= 256);
          const sealed = vault.seal("result", ref(w, event, digest), receipt);
          requireState(
            db
              .prepare(
                "UPDATE im_outbox SET state='accepted',receipt=? WHERE content=? AND state='unknown'",
              )
              .run(sealed, exact).changes === 1,
          );
          db.prepare("UPDATE delivery SET state='accepted',result=? WHERE goal=?").run(
            sealed,
            w.id,
          );
          db.prepare("UPDATE work SET state='done',revision=revision+1 WHERE id=?").run(w.id);
        });
        return true;
      }
      let reserved = false;
      await exchange(
        c.transport,
        c.target,
        (send) =>
          write(() => {
            if (!reserved) {
              requireState(approved(w).digest === digest);
              send?.();
              return;
            }
            const row = get(w.id);
            requireState(
              row &&
                current(row) &&
                row.state === "unknown" &&
                toolScope(row.room).version === body.roomPolicy &&
                clock() >= row.checked &&
                clock() < body.expires &&
                capability.active(row.actor).epoch === c.epoch,
            );
            send?.();
          }),
        (manifest) =>
          write(() => {
            requireState(manifest === inventory && approved(w).digest === digest);
            db.prepare("INSERT INTO delivery VALUES(?,?,'unknown',NULL)").run(w.id, event);
            db.prepare("UPDATE work SET state='unknown',revision=revision+1 WHERE id=?").run(w.id);
            capability.log(w.actor, c.epoch, "dispatch", digest);
            reserved = true;
            return { name: body.tool, text: body.text };
          }),
        (call) =>
          write(() => {
            const row = get(w.id);
            requireState(
              reserved &&
                row &&
                current(row) &&
                row.state === "unknown" &&
                call.name === body.tool &&
                toolScope(row.room).version === body.roomPolicy &&
                call.text === body.text &&
                clock() >= row.checked &&
                clock() < body.expires &&
                capability.active(w.actor).epoch === c.epoch,
            );
            const result =
              call.name === "inspect" ? String(Buffer.byteLength(call.text)) : call.text;
            const sealed = vault.seal("result", ref(w, event, digest), result);
            db.prepare("INSERT INTO sample_receipt VALUES(?,?,?,?)").run(
              w.id,
              w.actor,
              event,
              sealed,
            );
            capability.log(w.actor, c.epoch, "receipt", sealed);
            return result;
          }),
        dir,
      ).catch((error) => {
        if (c.transport === "stdio") capability.invalidate(w.actor, c.epoch);
        throw error;
      });
      reconcile();
    } catch {
      write(() => {
        teamVersion();
        if (get(w.id)?.revision !== w.revision) return;
        db.prepare("UPDATE work SET state='answered',revision=revision+1 WHERE id=?").run(w.id);
        db.prepare("UPDATE proposal SET state='void' WHERE goal=? AND state='approve'").run(w.id);
      });
    }
    return true;
  }
  // Only instantiated by trusted transport code. No raw webhook route.
  function channel<T>(verify: (raw: T) => VerifiedMessage | null) {
    const adapter = imAdapter(db, verify);
    function changeAudience(room: string) {
      if (db.prepare("UPDATE room SET generation=generation+1 WHERE id=?").run(room).changes)
        db.exec("UPDATE installation SET revision=revision+1 WHERE id=1");
    }
    function bind(
      b: Binding,
      cap: number,
      code?: string,
      requested: Record<string, number> = { [b.actor]: cap },
    ) {
      return write(() => {
        teamVersion();
        const a = access(b.workspace, b.actor);
        requireState(
          a &&
            (b.kind === "private") === (b.workspace === b.actor) &&
            Number.isSafeInteger(cap) &&
            cap >= 0 &&
            cap <= 10000,
        );
        if (b.kind === "group")
          requireState(
            !db.prepare("SELECT 1 FROM im_link WHERE room=? AND enabled=1").get(b.workspace),
          );
        const guests =
          b.kind === "group"
            ? db
                .prepare(
                  "SELECT subject FROM guest WHERE room=? AND platform=? AND tenant=? AND removed IS NULL",
                )
                .all(b.workspace, b.platform, b.tenant)
                .map((r) => String(r.subject))
            : [];
        requireState(!guests.includes(b.sender));
        const config = { ...b, guests, limits: freezeLimits(b.workspace, b.actor, cap, requested) };
        const epoch = adapter.bind(config, code);
        if (b.kind === "group") changeAudience(b.workspace);
        db.prepare("INSERT INTO im_link VALUES(?,?,?,?,?,1)").run(
          epoch,
          b.workspace,
          a.generation + Number(b.kind === "group"),
          b.actor,
          cap,
        );
        return epoch;
      });
    }
    function receive(input: T) {
      return write(() => {
        const version = teamVersion();
        const message = adapter.receive(input);
        if (!message || message === "duplicate" || message === "paired") return message;
        const r = db
          .prepare(
            "SELECT i.body,l.*,b.config FROM im_inbox i JOIN im_link l ON i.epoch=l.epoch JOIN im_binding b ON b.epoch=l.epoch WHERE i.id=? AND l.enabled=1",
          )
          .get(message);
        requireState(r);
        const room = String(r.room),
          actor = String(r.actor);
        requireState(access(room, actor)?.generation === r.generation);
        const { text, sender } = JSON.parse(String(r.body));
        const config = JSON.parse(String(r.config));
        const owner = config.sender === sender;
        const receipt = apply({
          action: "send",
          version,
          room,
          actor,
          key: message,
          text,
          cap: owner ? Number(r.cap) : 0,
          limits: owner ? (config.limits ?? { [actor]: Number(r.cap) }) : {},
        });
        db.prepare("INSERT INTO im_goal VALUES(?,?,?)").run(receipt.id, message, String(r.epoch));
        return receipt.id;
      });
    }
    function unbind(epoch: string) {
      write(() => {
        teamVersion();
        adapter.unbind(epoch);
        const link = db.prepare("SELECT room FROM im_link WHERE epoch=? AND enabled=1").get(epoch);
        if (link) changeAudience(String(link.room));
        db.prepare("UPDATE im_link SET enabled=0 WHERE epoch=?").run(epoch);
      });
    }
    return {
      bind,
      receive,
      unbind,
      setMention: (epoch: string, required: boolean) =>
        write(() => {
          teamVersion();
          return adapter.setMention(epoch, required);
        }),
    };
  }
  return { show, change, run, capability, dispatch, channel };
}
