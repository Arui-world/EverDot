import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export function terms(value: string) {
  return new Set(value.toLowerCase().match(/\p{Script=Han}|[\p{Script=Latin}\p{Nd}]+/gu) ?? []);
}
type Candidate = { text: string; id: string; observed: number };
// Callers supply only visible versions. Encode terms so unicode61 cannot split
// or fold them differently, or interpret user data as MATCH syntax.
const token = (term: string) => `t${createHash("sha256").update(term).digest("hex")}`;
export function search<T extends Candidate>(
  docs: T[],
  query: string,
  k: number,
  deadline = Infinity,
) {
  const words = [...terms(query)].map(token);
  if (!words.length || !docs.length) return [];
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE idx USING fts5(words,detail=none)");
    const insert = db.prepare("INSERT INTO idx(rowid,words) VALUES(?,?)");
    const check = () => {
      if (Date.now() >= deadline) throw Error("search deadline");
    };
    for (const [i, doc] of docs.entries()) {
      check();
      insert.run(i, [...terms(doc.text)].map(token).join(" "));
    }
    const match = db.prepare("SELECT rowid FROM idx WHERE idx MATCH ?");
    const scores = new Map<number, number>();
    for (const word of words) {
      check();
      for (const row of match.iterate(word)) {
        const n = Number(row.rowid);
        scores.set(n, (scores.get(n) ?? 0) + 1);
      }
    }
    const ranked = [...scores]
      .map(([i, score]) => ({ doc: docs[i] as T, score }))
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.doc.observed - a.doc.observed ||
          (a.doc.id < b.doc.id ? -1 : a.doc.id > b.doc.id ? 1 : 0),
      );
    check();
    return ranked.slice(0, k).map((x) => x.doc);
  } finally {
    db.close();
  }
}
