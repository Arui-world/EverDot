import { randomUUID } from "node:crypto";
import { allowance, browserPolicy } from "../../core/src/browser.js";
import { objectTuple, objectLimit, type ObjectProof } from "../../core/src/browser-manifest.js";
import { type ContentRule, checkedBytes, sha256 } from "../../evidence/src/browser-content.js";
import type { browserVault } from "../../evidence/src/browser-vault.js";
import type { Store } from "./inbox.js";

type Vault = ReturnType<typeof browserVault>;
type Origin = Omit<ObjectProof, "key" | "digest" | "length">;
type Source = { proof: ObjectProof; version: string; rule: ContentRule };
type Row = {
  id: string;
  attempt: string;
  type: ContentRule["type"];
  source: string | null;
  length: number | null;
  digest: string | null;
  fileIdentity: string | null;
};

function ensure(value: unknown): asserts value {
  if (!value) throw Error("unverified browser evidence");
}

// The gateway supplies the current writer/claim check. Registration after a
// crash takes only the original attempt, never replacement bytes or a new key.
export function browserEvidence(store: Store, vault: Vault) {
  const { db } = store;
  const row = (key: string) =>
    db.prepare("SELECT * FROM browser_object WHERE id=?").get(key) as Row | undefined;
  function verifyOrigin(o: Origin) {
    ensure(db.isTransaction && store.authorized());
    ensure(
      db
        .prepare(`SELECT 1 FROM browser_attempt t JOIN browser_action a ON a.id=t.action AND a.event=t.event
 JOIN goal_step s ON s.event=a.event JOIN goal g ON g.id=s.goal JOIN event e ON e.id=s.event
 JOIN run r ON r.id=t.run AND r.event=s.event AND r.epoch=t.epoch
 JOIN binding b ON b.session=g.session AND b.dot=g.dot AND b.principal=g.principal AND b.chat=g.chat
 JOIN installation i ON i.authority=g.authority AND i.mode=? JOIN browser_instance j ON j.id=1
 WHERE json_extract(j.binding,'$[0]')=? AND t.authority=i.authority AND i.authority=? AND b.dot=? AND g.id=?
 AND s.ordinal=? AND s.event=? AND b.session=? AND a.submission=? AND e.submission=a.submission
 AND a.task=? AND a.call=? AND a.ordinal=? AND a.name=? AND t.id=? AND a.page=? AND a.conditions=?`)
        .get(
          browserPolicy,
          o.instance,
          o.authority,
          o.dot,
          o.goal,
          o.period,
          o.event,
          o.session,
          o.submission,
          o.task,
          o.call,
          o.ordinal,
          o.type,
          o.attempt,
          o.page,
          o.conditions,
        ),
    );
    ensure(
      o.version === 1 &&
        ((o.type === "download" && o.ordinal === 5) || (o.type === "capture" && o.ordinal === 6)),
    );
  }
  function reserve(origin: Origin, check: () => void) {
    return store.write(() => {
      check();
      verifyOrigin(origin);
      const { used } = db
        .prepare(`SELECT coalesce(sum(CASE WHEN o.fileIdentity IS NULL THEN reserved ELSE length END),0) used
     FROM browser_object o JOIN browser_attempt a ON a.id=o.attempt WHERE a.event=?`)
        .get(origin.event) as { used: number };
      const max = objectLimit[origin.type];
      ensure(allowance("bytes", used, max));
      const key = randomUUID();
      db.prepare("INSERT INTO browser_object(id,attempt,type,reserved) VALUES(?,?,?,?)").run(
        key,
        origin.attempt,
        origin.type,
        max,
      );
      return key;
    });
  }
  function original(key: string, check: () => void, expected?: ObjectProof) {
    const snapshot = store.write(() => {
      check();
      const record = row(key);
      ensure(record?.source);
      const src = JSON.parse(record.source) as Source;
      const p = src.proof;
      ensure(
        p.key === key &&
          p.attempt === record.attempt &&
          p.type === record.type &&
          p.length === record.length &&
          p.digest === record.digest &&
          p.type === src.rule.type,
      );
      verifyOrigin(p);
      if (expected)
        ensure(
          record.fileIdentity &&
            JSON.stringify(objectTuple(expected)) === JSON.stringify(objectTuple(p)),
        );
      return { record, src };
    });
    const { src, record } = snapshot;
    const result = vault.read(src.proof, src.version, src.rule, record.fileIdentity ?? undefined);
    return store.write(() => {
      check();
      verifyOrigin(src.proof);
      const current = row(key);
      ensure(
        current &&
          current.source === record.source &&
          current.attempt === record.attempt &&
          current.digest === record.digest &&
          current.length === record.length,
      );
      if (current.fileIdentity === null) {
        ensure(!expected && !record.fileIdentity);
        ensure(
          db
            .prepare(
              "UPDATE browser_object SET fileIdentity=? WHERE id=? AND source=? AND fileIdentity IS NULL",
            )
            .run(result.identity, key, record.source).changes === 1,
        );
      } else ensure(current.fileIdentity === result.identity);
      return { proof: src.proof, data: result.data };
    });
  }
  function save(
    origin: Origin,
    rule: ContentRule,
    chunks: Iterable<Uint8Array>,
    check: () => void,
    afterSync?: () => void,
    reserved?: string,
  ) {
    ensure(rule.type === origin.type);
    const frozen = structuredClone({ origin, rule });
    const key = reserved ?? reserve(frozen.origin, check);
    const data = checkedBytes(chunks, frozen.rule);
    const proof = { ...frozen.origin, key, length: data.length, digest: sha256(data) };
    objectTuple(proof);
    const src: Source = { proof, rule: frozen.rule, version: vault.version };
    store.write(() => {
      check();
      verifyOrigin(proof);
      ensure(row(key)?.attempt === proof.attempt && row(key)?.type === proof.type);
      ensure(
        db
          .prepare(
            "UPDATE browser_object SET source=?,length=?,digest=? WHERE id=? AND source IS NULL",
          )
          .run(JSON.stringify(src), proof.length, proof.digest, key).changes === 1,
      );
    });
    vault.create(proof, src.version, data);
    afterSync?.();
    return original(key, check).proof;
  }
  return {
    reserve,
    save,
    recover: (key: string, check: () => void) => original(key, check).proof,
    read: (expected: ObjectProof, check: () => void) =>
      original(expected.key, check, expected).data,
  };
}
