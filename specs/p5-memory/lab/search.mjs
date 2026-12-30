import assert from "node:assert/strict";
import { search } from "../../../dist/packages/memory/src/search.js";
for (const size of [10, 1000]) {
  const docs = Array.from({ length: size }, (_, n) => ({
    id: String(n),
    observed: n,
    text: `测试 alpha ${n}`,
  }));
  const tail = { id: "tail", observed: 0, text: "终𠀀" };
  docs.push(tail);
  for (const n of [255, 256, 257, 16383, 16384]) {
    const query = `${"x".repeat(n - 7)}终𠀀`;
    assert.equal(Buffer.byteLength(query), n);
    assert.deepEqual(search(docs, query, 5), [tail]);
  }
  assert.equal(search(docs, ' "alpha" !!! * ', 1)[0].id, String(size - 1));
  assert.equal(search(docs, "？！", 5).length, 0);
  assert.deepEqual(
    search(
      [
        { ...tail, id: "b" },
        { ...tail, id: "a" },
      ],
      "终",
      2,
    ).map((x) => x.id),
    ["a", "b"],
  );
  const query = `${Array.from({ length: 2800 }, (_, i) => `w${i}`).join(" ")} 终𠀀`;
  const times = [],
    rss = process.memoryUsage().rss;
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    assert.deepEqual(search(docs, query, 5), [tail]);
    times.push(performance.now() - start);
  }
  console.log({
    size,
    bytes: Buffer.byteLength(query),
    p95ms: times.sort((a, b) => a - b)[18],
    rssDelta: process.memoryUsage().rss - rss,
  });
}
