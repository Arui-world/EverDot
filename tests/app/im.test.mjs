import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { created, imAdapter, platforms, imSchema } from "../../dist/packages/channels/src/im.js";
import { transaction } from "../../dist/apps/server/src/control.js";
import { normalize } from "../../dist/packages/channels/src/im-message.js";
test("AC05.3 adapter event fields only after proof, reject edits and bot authors", () => {
  const proof = {
    tenant: "t",
    bot: "b",
    audience: "members",
    uncertainty: 0,
    event: "1",
    mentionIds: ["b"],
    thread: "",
  };
  const telegram = {
    update_id: 1,
    message: {
      message_id: 2,
      date: 30,
      chat: { id: -1, type: "supergroup" },
      from: { id: 4, is_bot: false },
      text: "hello",
    },
  };
  const feishu = {
    header: { event_type: "im.message.receive_v1", event_id: "1", tenant_key: "t" },
    event: {
      sender: { sender_id: { open_id: "4" }, sender_type: "user" },
      message: {
        message_type: "text",
        chat_type: "group",
        chat_id: "-1",
        message_id: "2",
        create_time: "30000",
        content: JSON.stringify({ text: "hello" }),
      },
    },
  };
  const dingtalk = {
    msgId: "2",
    robotCode: "b",
    senderCorpId: "t",
    conversationType: "2",
    senderStaffId: "4",
    conversationId: "-1",
    msgtype: "text",
    createAt: 30000,
    text: { content: "hello" },
  };
  for (const [platform, body] of Object.entries({ telegram, feishu, dingtalk })) {
    const m = normalize({ ...proof, platform }, body);
    assert.equal(m.time.earliest, 30000);
    assert.equal(m.kind, "group");
    assert.equal(m.sender, "4");
    assert.equal(m.message, "2");
    assert.equal(normalize({ ...proof, platform, uncertainty: undefined }, body), null);
  }
  telegram.message.from.is_bot = true;
  assert.equal(normalize({ ...proof, platform: "telegram" }, telegram), null);
  assert.equal(normalize({ ...proof, platform: "feishu", tenant: "wrong" }, feishu), null);
  assert.equal(normalize({ ...proof, platform: "dingtalk", bot: "wrong" }, dingtalk), null);
});
for (const platform of platforms)
  test(`AC05.2 V2 ${platform} synthetic adapter boundary`, (t) => {
    const db = new DatabaseSync(":memory:");
    db.exec(imSchema);
    t.after(() => db.close());
    const verified = new WeakSet();
    let now = 1;
    const api = imAdapter(
      db,
      (m) => (verified.has(m) ? m : null),
      () => now,
    );
    const time = (n, uncertainty = 0) => created(platform, n, uncertainty);
    const b = {
      platform,
      tenant: "t",
      bot: "b",
      chat: "c",
      sender: "u",
      actor: "a",
      workspace: "w",
      audience: "users",
      kind: "private",
      boundary: { earliest: 1, latest: 2 },
    };
    const code = "1234567890abcdef";
    const event = (id, n, extra = {}) => ({
      platform,
      tenant: "t",
      bot: "b",
      chat: "c",
      sender: "u",
      audience: "users",
      kind: b.kind,
      message: id,
      event: id,
      thread: "thread",
      mentions: ["b"],
      text: "hello",
      time: time(n),
      ...extra,
    });
    const send = (m) => {
      verified.add(m);
      return api.receive(m);
    };
    transaction(db, () => {
      if (!["feishu", "telegram", "dingtalk"].includes(platform)) {
        assert.throws(() => api.bind(b, code));
        return;
      }
      let epoch = api.bind(b, code);
      assert.equal(api.receive(event("bad", 4)), null);
      assert.equal(send(event("bad", 4, { sender: "wrong" })), null);
      const pair = event("pair", 5, { text: platform === "feishu" ? "hello" : `/pair ${code}` });
      if (platform !== "feishu") {
        assert.equal(send(event("wrong", 4, { text: "/pair other" })), null);
        now += 300000;
        assert.equal(send(pair), null);
        api.unbind(epoch);
        epoch = api.bind(b, code);
      }
      assert.equal(send(pair), "paired");
      assert.equal(send(pair), null);
      const valid = event("msg", 6);
      const id = send(valid);
      assert.ok(id);
      assert.equal(send(valid), "duplicate");
      assert.equal(send({ ...valid, text: "different" }), null);
      assert.equal(
        api.reserve(id, "reply", () => false),
        null,
      );
      assert.ok(api.reserve(id, "reply", (exact) => JSON.parse(exact).thread === "thread"));
      assert.equal(
        api.reserve(id, "reply", () => true),
        null,
      );
      api.unbind(epoch);
      b.kind = "group";
      b.boundary = time(7);
      epoch = api.bind(b);
      assert.equal(send(event("mention", 9, { mentions: [] })), null);
      assert.ok(api.setMention(epoch, false));
      const old = send(event("old", 10, { mentions: [] }));
      assert.ok(old);
      api.setMention(epoch, true);
      assert.equal(send(event("miss", 11, { mentions: [] })), null);
      api.unbind(epoch);
      b.boundary = time(20);
      api.bind(b);
      assert.equal(
        api.reserve(old, "reply", () => true),
        null,
      );
      for (const n of [8, 10, 15, 20]) assert.equal(send(event(`late${n}`, n)), null);
      assert.equal(send(event("uncertain", 21, { time: time(21, 1) })), null);
      assert.equal(send(event("old", 25)), null);
      assert.ok(send(event("later", 24)));
      assert.ok(send(event("earlier", 23)));
      assert.equal(db.prepare("SELECT COUNT(*) n FROM im_inbox").get().n, 4);
    });
  });
