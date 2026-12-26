import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMessage, admission } from "../../dist/packages/core/src/message.js";

test("AC02.1 exact content includes whitespace and Unicode representation", () => {
  const m = { key: "k", text: "  é\r\n" };
  assert.deepEqual(parseMessage(m), m);
  assert.equal(admission(undefined, m.text), "new");
  assert.equal(admission(m.text, m.text), "duplicate");
  for (const changed of ["  é\n", "é", "  e\u0301\r\n"])
    assert.equal(admission(m.text, changed), "conflict");
});

test("AC01.3 only bounded, unambiguous private messages enter the service", () => {
  const m = { key: "k".repeat(128), text: "𐀀".repeat(4096) };
  assert.deepEqual(parseMessage(m), m);
  for (const input of [
    null,
    [],
    {},
    { ...m, key: `${m.key}k` },
    { ...m, text: `${m.text}a` },
    { ...m, key: " " },
    { ...m, text: " " },
    { ...m, dot: "override" },
    { ...m, text: "x\0y" },
    { ...m, text: "\ud800" },
  ])
    assert.equal(parseMessage(input), null);
});
