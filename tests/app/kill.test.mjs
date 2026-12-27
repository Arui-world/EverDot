import test from "node:test";
import { killAt } from "./p2-matrix.mjs";
for (const point of [
  "decision",
  "execute",
  "effect",
  "receipt",
  "visibility",
  "delivered",
  "generation",
]) {
  test(`${point === "generation" ? "AC02.5" : "AC02.1"} P2 crash ${point}`, (t) =>
    killAt(t, point));
}
test("AC02.2 P2 unavailable receipt", (t) => killAt(t, "effect", { unknown: true }));
for (const point of ["claimed", "effect"])
  for (const revoke of ["before", "after"])
    test(`AC02.4 P2 ${point} revoke ${revoke}`, (t) => killAt(t, point, { revoke }));
