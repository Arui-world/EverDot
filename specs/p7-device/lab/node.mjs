// V02 only. One synthetic node. No desktop, network or product imports.
import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

const dir = process.argv[2];
const node = new DatabaseSync(join(dir, "node.db"));
node.exec(`
  CREATE TABLE IF NOT EXISTS identity(privateKey TEXT, publicKey TEXT, generation INTEGER);
  CREATE TABLE IF NOT EXISTS journal(id TEXT PRIMARY KEY, intent TEXT, started INTEGER DEFAULT 0, receipt TEXT);
`);
if (!node.prepare("SELECT 1 FROM identity").get()) {
  const keys = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  node.prepare("INSERT INTO identity VALUES(?,?,1)").run(keys.privateKey, keys.publicKey);
}
const { privateKey, publicKey } = node.prepare("SELECT * FROM identity").get();
const entry = node.prepare("SELECT * FROM journal WHERE id=?");
const current = () => node.prepare("SELECT generation FROM identity").get().generation;
let stopped = false;
let pending;
let running;
function handle({ action, intent, now, fault }) {
  const { id, generation, target, content, deadline } = intent;
  const serialized = JSON.stringify(intent);
  if (action === "query") return entry.get(id)?.receipt ?? null;
  if (action === "app-ack") {
    if (running !== serialized) return "denied";
    running = undefined;
    const message = JSON.stringify({ intent, result: "applied" });
    const signature = sign(null, Buffer.from(message), privateKey).toString("base64");
    node.prepare("UPDATE journal SET receipt=? WHERE id=?")
      .run(JSON.stringify({ message, signature }), id);
    return "recorded";
  }
  if (action === "takeover") {
    stopped = true;
    node.exec("UPDATE identity SET generation=generation+1");
    return "stopped";
  }
  const request = pending;
  if (action === "grant") pending = undefined;
  if (stopped || generation !== current() || now >= deadline) return "denied";
  if (action === "prepare") {
    if (pending || running || entry.get(id)) return "denied";
    node.prepare("INSERT INTO journal(id,intent) VALUES(?,?)").run(id, serialized);
    pending = { serialized, now };
    return "ready";
  }
  // A grant is a response to this connection's outstanding request, never a restart command.
  if (action !== "grant" || !request || request.serialized !== serialized ||
      now < request.now || !process.connected) return "denied";
  const start = node.prepare("UPDATE journal SET started=1 WHERE id=? AND intent=? AND started=0");
  if (start.run(id, serialized).changes !== 1) return "denied";
  if (fault === "before-write") return fault;
  running = serialized;
  return { write: { id, target, content } };
}
process.on("message", (request) => process.send({ result: handle(request) }));
process.on("disconnect", () => {
  node.close();
});
process.send({ publicKey });
