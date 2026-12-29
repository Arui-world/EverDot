import { randomUUID, createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
const digest = (data) => createHash("sha256").update(data).digest("hex");
function chunk(name, data) {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length);
  b.write(name, 4);
  data.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, -4)), 8 + data.length);
  return b;
}
function capture(html) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(640);
  head.writeUInt32BE(96, 4);
  head[8] = 8;
  head[9] = 2;
  const image = Buffer.alloc(1921 * 96, 255);
  for (let i = 0; i < 96; i++) image[1921 * i] = 0;
  for (const [, x, y] of html.matchAll(/<rect x="(\d+)" y="(\d+)"/g)) {
    for (let i = 0; i < 8; i++) {
      const base = 1921 * (Number(y) + i) + 1 + Number(x) * 3;
      image.fill(0, base, base + 24);
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(image)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}
let notify = () => {};
export function getWireEvents(fn) {
  notify = fn;
}
export async function isolatePrevious() {}
export async function containers() {
  const sid = randomUUID(),
    frame = randomUUID();
  const origin = "http://activity.invalid";
  let action,
    ticket,
    result,
    url,
    html,
    alias,
    slot,
    closed = false;
  function done(value = "") {
    result = ["done", action[0], url, digest(html), value];
  }
  return {
    execution: randomUUID(),
    endpoint: randomUUID(),
    sid,
    frame,
    async close() {
      closed = true;
    },
    async digest(b64) {
      return digest(Buffer.from(b64, "base64"));
    },
    async receive() {
      if (!result || closed) throw Error();
      const message = result;
      result = null;
      return message;
    },
    send(line) {
      if (closed || result) throw Error();
      if (line[0] === "release") {
        if (action[1] === "submit") notify("station_commit");
        if (action[1] === "download") {
          notify("download_bytes", Buffer.from(line[2], "base64").length);
          return done(line[2]);
        }
        html = Buffer.from(line[2], "base64").toString();
        if (action[1] === "detail") notify("page", html);
        return done();
      }
      if (line[0] === "prepare") {
        if (ticket) throw Error();
        ticket = line.slice(1);
        result = ["ready", ...ticket];
        notify("prepared");
        return;
      }
      if (
        !ticket ||
        line[0] !== "execute" ||
        JSON.stringify(line.slice(1, 5)) !== JSON.stringify(ticket) ||
        Date.now() >= ticket[3]
      )
        throw Error();
      ticket = undefined;
      action = [line[1], ...line.slice(5)];
      const [cmd, step, id, arg] = action;
      notify("action", step);
      const base = origin + "/" + id;
      if (["list", "detail", "download", "submit"].includes(step)) {
        const post = step === "submit";
        if (post) notify("button");
        const path = post
          ? origin + "/join/" + id
          : base + "/" + (step === "download" ? "notes" : step);
        if (step !== "download") url = path;
        result = [
          "held",
          cmd,
          sid,
          frame,
          randomUUID(),
          randomUUID(),
          step === "list" ? null : post ? "formSubmissionPost" : "anchorClick",
          path,
          post ? "POST" : "GET",
          post ? "alias=" + alias + "&slot=" + slot : "",
          post ? "application/x-www-form-urlencoded" : "",
        ];
        return;
      }
      if (step === "read-list") return done("/" + id + "/detail");
      if (step === "read-detail") return done(html.match(/aria-label="([^"]+)"/)[1]);
      if (step === "capture") return done(capture(html));
      if (step === "alias") alias = arg;
      else if (step === "slot") slot = arg;
      else throw Error();
      done([
        ["alias", alias],
        ["slot", slot ?? ""],
        ["", ""],
      ]);
    },
  };
}
