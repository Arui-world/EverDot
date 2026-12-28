import type { Store } from "./inbox.js";
import { fits } from "../../core/src/goal.js";
export type Charge = {
  id: number;
  event: string;
  maximum: number;
  state: string;
  cost: number | null;
  receipt: string | null;
};
export function settle(store: Store, row: Charge, state: "void" | "settled") {
  const { db } = store;
  const cost = state === "void" ? 0 : row.cost;
  if (cost === null || !fits(row.maximum, 0, cost)) throw Error("invalid receipt");
  if (
    db
      .prepare("UPDATE goal_request SET state=? WHERE id=? AND state=?")
      .run(state, row.id, row.state).changes !== 1
  )
    throw Error("request changed");
  if (
    db
      .prepare(
        "UPDATE goal SET used=used+?,reserved=reserved-? WHERE id=(SELECT goal FROM goal_step WHERE event=?)",
      )
      .run(cost, row.maximum, row.event).changes !== 1
  )
    throw Error("lost reservation");
  db.prepare("UPDATE attempt SET state=?,finished=? WHERE id=?").run(
    state === "void" ? "unsent" : "returned",
    Date.now(),
    row.id,
  );
}

// Only after acquisition of the binding-wide host lock. An armed attempt is
// ambiguous even when the last transaction was rolled back.
export function recoverRequests(store: Store, event: string) {
  const { db } = store;
  const rows = db
    .prepare("SELECT * FROM goal_request WHERE event=? AND state NOT IN ('settled','void')")
    .all(event) as Charge[];
  let clear = true;
  for (const row of rows) {
    if (row.state === "reserved") settle(store, row, "void");
    else if (row.state === "returned" && row.receipt !== null) settle(store, row, "settled");
    else {
      db.prepare(
        "UPDATE goal_request SET state='unknown' WHERE id=? AND state IN ('armed','admitted')",
      ).run(row.id);
      db.prepare("UPDATE attempt SET state='unknown' WHERE id=?").run(row.id);
      clear = false;
    }
  }
  return clear;
}
