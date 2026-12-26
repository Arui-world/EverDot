import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { openControl } from "../../dist/apps/server/src/control.js";
import { consumer } from "../../dist/packages/worker/src/inbox.js";
import { execute } from "../../dist/packages/runtime/src/session.js";
import { dispatch, enqueue } from "../../dist/packages/worker/src/outbox.js";
import { fixture } from "./fixture.mjs";

function setup(t) {
  const { config, connections } = fixture(t);
  function connect() {
    const store = openControl(config);
    connections.add(store.db);
    return store;
  }
  const store = connect();
  const first = store.accept({ key: "a", text: "first" });
  store.accept({ key: "b", text: "second" });
  const worker = consumer(store, () => 100);
  const job = worker.claim();
  return { store, connect, worker, job, first };
}
async function complete(store, w, job, respond) {
  return execute(store, w, job, { respond, publish: (text) => enqueue(store, job, text) });
}

function contention(t, store, ms) {
  assert.equal(store.db.prepare("PRAGMA busy_timeout").get().timeout, 3000);
  const write = store.write;
  let busy = 0,
    exit;
  t.mock.method(store, "write", (fn) => {
    try {
      return write(fn);
    } catch (error) {
      if (error.errcode === 5) busy++;
      throw error;
    }
  });
  t.after(async () => {
    if (exit) await exit;
  });
  return {
    async lock() {
      const thread = new Worker(new URL("./control-lock.mjs", import.meta.url), {
        workerData: { file: store.db.location(), ms },
      });
      exit = once(thread, "exit");
      const [state] = await Promise.race([once(thread, "message"), exit]);
      assert.equal(state, "locked");
    },
    async verify(count) {
      assert.deepEqual(await exit, [0]);
      assert.equal(busy, count);
    },
  };
}

test("AC04.1 R1 sustained lock spans mapping and reconciliation phase writes", async (t) => {
  const { store, job, worker, connect, first } = setup(t);
  const lock = contention(t, store, 7300);
  const open = Harness.open;
  let done,
    calls = 0;
  t.mock.method(Harness, "open", async (...args) => {
    const h = await open(...args);
    const root = h.root.bind(h);
    h.root = async (...args) => {
      const conversation = await root(...args);
      const submit = conversation.submit.bind(conversation);
      conversation.submit = async (...input) => {
        const receipt = await submit(...input);
        if (input[0].requestId === first.id) {
          done = await receipt.wait(ctx);
          await lock.lock();
        }
        return receipt;
      };
      return conversation;
    };
    return h;
  });
  const respond = async () => {
    calls++;
    return "ok";
  };
  await assert.rejects(complete(store, worker, job, respond), { errcode: 5 });
  await lock.verify(2);
  assert.equal(done.status, "done");
  assert.equal(calls, 1);
  assert.deepEqual(
    store.read().map((r) => r.state),
    ["claimed", "pending"],
  );
  const next = connect();
  const successor = consumer(next, () => 15100);
  const retry = successor.claim();
  assert.equal(retry?.id, first.id);
  assert.equal(retry.submission, null);
  assert.equal(await complete(next, successor, retry, respond), true);
  assert.equal(
    next.db.prepare("SELECT submission FROM event WHERE id=?").get(first.id).submission,
    done.id,
  );
  assert.equal(calls, 1);
  assert.equal(next.db.prepare("SELECT count(*) n FROM attempt").get().n, 1);
  await verifyQueue(next, first);
});

for (const fault of ["abort", "lock", "ignore"]) {
  test(`AC04.2 R2 sustained audit fault at takeover: ${fault}`, async (t) => {
    const { store, job, worker, connect, first } = setup(t);
    let calls = 0;
    const respond = async () => {
      calls++;
      return "ok";
    };
    store.db.exec(
      "CREATE TEMP TRIGGER fail_finish BEFORE UPDATE ON attempt WHEN NEW.state='returned' BEGIN SELECT RAISE(ABORT,'finish'); END",
    );
    await assert.rejects(complete(store, worker, job, respond));
    const second = connect();
    const owner = consumer(second, () => 15100);
    const takeover = owner.claim();
    assert.equal(takeover?.id, first.id);
    assert.ok(takeover.submission);
    const lock = fault === "lock" ? contention(t, second, 4100) : null;
    const open = Harness.open;
    let pending;
    t.mock.method(
      Harness,
      "open",
      async (...args) => {
        const h = await open(...args);
        pending = (await h.inspect(ctx)).tasks.map((task) => task.record.id);
        await lock?.lock();
        return h;
      },
      { times: 1 },
    );
    if (!lock) {
      const raise = fault === "abort" ? "RAISE(ABORT,'repair')" : "RAISE(IGNORE)";
      second.db.exec(
        `CREATE TEMP TRIGGER fail_repair BEFORE UPDATE ON attempt WHEN NEW.state='interrupted' BEGIN SELECT ${raise}; END`,
      );
    }
    const expected = lock
      ? { errcode: 5 }
      : fault === "abort"
        ? /repair/
        : /attempt recovery incomplete/;
    await assert.rejects(complete(second, owner, takeover, respond), expected);
    if (lock) await lock.verify(1);
    assert.equal(calls, 1);
    assert.deepEqual(
      second.read().map((r) => r.state),
      ["claimed", "pending"],
    );
    assert.deepEqual(
      second.db
        .prepare("SELECT state FROM attempt")
        .all()
        .map((a) => a.state),
      ["started"],
    );
    const third = connect();
    const successor = consumer(third, () => 30100);
    const retry = successor.claim();
    assert.equal(retry?.id, first.id);
    assert.equal(retry.submission, takeover.submission);
    assert.equal(await complete(third, successor, retry, respond), true);
    assert.equal(calls, 2);
    const event = third.db.prepare("SELECT submission,task FROM event WHERE id=?").get(first.id);
    assert.equal(event.submission, takeover.submission);
    assert.ok(pending.includes(event.task));
    const audit = third.db
      .prepare("SELECT state,run,reason,finished FROM attempt ORDER BY id")
      .all();
    assert.deepEqual(
      audit.map((a) => [a.state, a.run, a.reason]),
      [
        ["interrupted", job.run, "initial"],
        ["returned", retry.run, "recovery"],
      ],
    );
    assert.ok(audit.every((a) => a.finished !== null));
    await verifyQueue(third, first);
  });
}
async function verifyQueue(store, first) {
  assert.equal(dispatch(store), true);
  assert.equal(dispatch(store), false);
  assert.equal(store.read(first.id)[0].answer, "ok");
  const w = consumer(store, () => 30100);
  const next = w.claim();
  assert.equal(next?.input, "second");
  assert.equal(await complete(store, w, next, async (_, turn) => `turn-${turn}`), true);
  assert.equal(dispatch(store), true);
  assert.deepEqual(
    store.read().map((row) => row.answer),
    ["ok", "turn-2"],
  );
  for (const table of ["visible", "outbox"]) {
    assert.equal(
      store.db.prepare(`SELECT count(*) n FROM ${table} WHERE event=?`).get(first.id).n,
      1,
    );
  }
  const rows = store.db.prepare("SELECT task,submission FROM event ORDER BY seq").all();
  assert.ok(rows[0].task && rows[0].submission);
  assert.notEqual(rows[0].submission, rows[1].submission);
  assert.equal(store.db.prepare("SELECT count(*) n FROM attempt WHERE state='started'").get().n, 0);
}

for (const fault of ["absent", "placed", "done", "mapping"]) {
  test(`AC04.1 R1 reconcile after ${fault} exception`, async (t) => {
    const { store, job, worker, first } = setup(t);
    const open = Harness.open;
    let injected = false,
      checked = 0,
      submitted = 0,
      calls = 0,
      original;
    t.mock.method(Harness, "open", async (storage, ...args) => {
      const lookup = storage.submissionByRequest.bind(storage);
      storage.submissionByRequest = async (...query) => {
        if (injected && query[1] === first.id) checked++;
        return lookup(...query);
      };
      const h = await open(storage, ...args);
      const root = h.root.bind(h);
      h.root = async (...args) => {
        const conversation = await root(...args);
        const submit = conversation.submit.bind(conversation);
        conversation.submit = async (input, context) => {
          if (input.requestId !== first.id) return submit(input, context);
          if (!injected && fault === "absent") {
            injected = true;
            throw Error("before submit");
          }
          const receipt = await submit(input, context);
          submitted++;
          original = receipt.id;
          if (!injected && fault !== "mapping") {
            if (fault === "done") await receipt.wait(ctx);
            const saved = await lookup(conversation.id, first.id, ctx);
            assert.equal(saved.status, fault);
            injected = true;
            throw Error("receipt lost");
          }
          return receipt;
        };
        return conversation;
      };
      return h;
    });
    if (fault === "mapping") {
      store.db.function("fail_once", () => {
        if (injected) return 0;
        injected = true;
        return 1;
      });
      store.db.exec(
        "CREATE TEMP TRIGGER fault BEFORE UPDATE OF submission ON event WHEN fail_once() BEGIN SELECT RAISE(ABORT,'mapping'); END",
      );
    }
    let error;
    try {
      await complete(store, worker, job, async () => {
        calls++;
        return "ok";
      });
    } catch (e) {
      error = e;
    }
    assert.ok(injected);
    assert.ok(checked > 0, `missing post-fault lookup, state=${store.read(first.id)[0].state}`);
    assert.ifError(error);
    assert.equal(submitted, 1);
    assert.equal(calls, 1);
    assert.equal(
      store.db.prepare("SELECT submission FROM event WHERE id=?").get(first.id).submission,
      original,
    );
    await verifyQueue(store, first);
  });
}

test("AC04.1 R1 reopen after Pi storage commits and then loses the receipt", async (t) => {
  const { store, job, worker, first } = setup(t);
  const open = Harness.open;
  let committed,
    opened = 0,
    calls = 0;
  t.mock.method(Harness, "open", async (storage, ...args) => {
    opened++;
    const commit = storage.commit.bind(storage);
    const h = await open(storage, ...args);
    const root = h.root.bind(h);
    h.root = async (...args) => {
      const conversation = await root(...args);
      if (!committed)
        storage.commit = async (...batch) => {
          const result = await commit(...batch);
          const saved = await storage.submissionByRequest(conversation.id, job.id, ctx);
          if (saved && !committed) {
            committed = saved.id;
            throw Error("commit receipt lost");
          }
          return result;
        };
      return conversation;
    };
    return h;
  });
  await complete(store, worker, job, async () => {
    calls++;
    return "ok";
  });
  assert.ok(committed);
  assert.equal(opened, 2);
  assert.equal(calls, 1);
  assert.equal(
    store.db.prepare("SELECT submission FROM event WHERE id=?").get(job.id).submission,
    committed,
  );
  await verifyQueue(store, first);
});

test("AC04.1 R1 mapping unavailable for the whole run permits later recovery", async (t) => {
  const { store, job, worker, connect, first } = setup(t);
  store.db.exec(
    "CREATE TEMP TRIGGER fault BEFORE UPDATE OF submission ON event BEGIN SELECT RAISE(ABORT,'mapping'); END",
  );
  await assert.rejects(
    complete(store, worker, job, async () => "ok"),
    /mapping/,
  );
  const next = connect();
  const successor = consumer(next, () => 15100);
  const retry = successor.claim();
  assert.equal(retry?.id, first.id);
  await complete(next, successor, retry, async () => "ok");
  await verifyQueue(next, first);
});

test("AC04.2 R2 interrupted metered call freezes without spending again", async (t) => {
  const { store, job, worker, connect, first } = setup(t);
  const next = connect();
  const successor = consumer(next, () => 15100);
  let calls = 0,
    retry;
  const options = {
    qwen: async () => {
      calls++;
      retry = successor.claim();
      throw Error("transport");
    },
    publish: () => assert.fail(),
  };
  await assert.rejects(execute(store, worker, job, options));
  assert.equal(retry?.id, first.id);
  await execute(next, successor, retry, options);
  assert.equal(calls, 1);
  assert.equal(next.read(first.id)[0].state, "review");
  assert.equal(next.db.prepare("SELECT state FROM attempt").get().state, "interrupted");
  assert.equal(successor.claim(), null);
});

for (const fault of ["insert", "update", "takeover", "busy"]) {
  test(`AC04.2 R2 recover original task after ${fault}`, async (t) => {
    const { store, connect, worker, job, first } = setup(t);
    const next = connect();
    const successor = consumer(next, () => 15100);
    let handoff,
      calls = 0,
      hit = 0;
    const db = store.db;
    db.exec("PRAGMA busy_timeout=0");
    if (fault === "insert" || fault === "update") {
      db.function("hit", () => {
        hit++;
        return 1;
      });
      db.exec(
        `CREATE TEMP TRIGGER fault BEFORE ${fault} ON attempt WHEN hit() AND ${fault === "update" ? "NEW.state='returned'" : "1"} BEGIN SELECT RAISE(ABORT,'audit'); END`,
      );
    }
    const respond = async () => {
      calls++;
      if (fault === "takeover") {
        handoff = successor.claim();
        hit++;
      }
      if (fault === "busy") {
        next.db.exec("BEGIN IMMEDIATE");
        hit++;
      }
      return "ok";
    };
    let failure;
    try {
      await complete(store, worker, job, respond);
    } catch (e) {
      failure = e;
    } finally {
      if (next.db.isTransaction) next.db.exec("ROLLBACK");
    }
    assert.equal(hit, 1);
    if (fault === "takeover") assert.ok(handoff);
    assert.equal(store.read(first.id)[0].state, "claimed");
    assert.equal(store.db.prepare("SELECT count(*) n FROM outbox").get().n, 0);
    assert.equal(calls, fault === "insert" ? 0 : 1);
    assert.ok(failure);
    const retry = handoff ?? successor.claim();
    assert.equal(retry?.id, job.id);
    assert.equal(worker.current(job), false);
    assert.ok(retry.submission);
    const open = Harness.open;
    const pending = [];
    t.mock.method(Harness, "open", async (...args) => {
      const h = await open(...args);
      const inspect = h.inspect.bind(h);
      h.inspect = async (...query) => {
        const snapshot = await inspect(...query);
        pending.push(...snapshot.tasks.map((task) => task.record.id));
        return snapshot;
      };
      return h;
    });
    const recovered = await complete(next, successor, retry, async () => {
      calls++;
      return "ok";
    });
    assert.equal(recovered, true);
    assert.equal(next.read(first.id)[0].state, "awaiting");
    assert.ok(
      pending.includes(next.db.prepare("SELECT task FROM event WHERE id=?").get(first.id).task),
    );
    assert.equal(
      next.db.prepare("SELECT submission FROM event WHERE id=?").get(first.id).submission,
      retry.submission,
    );
    const audit = next.db.prepare("SELECT state,run FROM attempt ORDER BY id").all();
    assert.deepEqual(
      audit.map((a) => a.state),
      fault === "insert" ? ["returned"] : ["interrupted", "returned"],
    );
    assert.equal(audit.at(-1).run, retry.run);
    if (fault !== "insert") assert.equal(audit[0].run, job.run);
    assert.equal(calls, audit.length);
    await verifyQueue(next, first);
  });
}

test("AC01.2 R4 poll by event ID uses a unique lookup without sorting", (t) => {
  const { store, first } = setup(t);
  const prepare = store.db.prepare.bind(store.db);
  let sql;
  t.mock.method(store.db, "prepare", (query) => {
    if (/FROM messages/i.test(query)) sql = query;
    return prepare(query);
  });
  assert.equal(store.read(first.id)[0].id, first.id);
  const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map((row) => row.detail)
    .join(" ");
  assert.match(plan, /SEARCH e USING (?:COVERING )?INDEX \S+ \(id=\?\)/i);
  assert.doesNotMatch(plan, /TEMP B-TREE/i);
  assert.deepEqual(store.read("missing"), []);
  assert.deepEqual(
    store.read().map((m) => m.input),
    ["first", "second"],
  );
});
