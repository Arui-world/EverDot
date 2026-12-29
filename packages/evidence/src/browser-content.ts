import { createHash } from "node:crypto";
import { crc32, inflateSync } from "node:zlib";
import { objectLimit } from "../../core/src/browser-manifest.js";

export type ContentRule =
  | { type: "download"; length: number; digest: string }
  | { type: "capture"; width: number; height: number; pixels: string };

export function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function requireContent(valid: unknown): asserts valid {
  if (!valid) throw Error("browser evidence content mismatch");
}

// The fixture's trusted renderer supplies the expected digest of the entire
// opaque RGB region, independently of the PNG produced by the browser.
function checkPng(data: Buffer, rule: Extract<ContentRule, { type: "capture" }>) {
  const { width, height } = rule;
  requireContent(
    Number.isSafeInteger(width) &&
      width >= 1 &&
      width <= 1920 &&
      Number.isSafeInteger(height) &&
      height >= 1 &&
      height <= 1080,
  );
  requireContent(data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")));
  const blocks: Buffer[] = [];
  let end = false,
    channels = 0,
    offset = 8,
    srgb = false;
  while (offset < data.length) {
    requireContent(!end && data.length >= offset + 12);
    const size = data.readUInt32BE(offset);
    const next = offset + 12 + size;
    requireContent(next <= data.length);
    const tag = data.toString("latin1", offset + 4, offset + 8);
    const chunk = data.subarray(offset + 8, next - 4);
    requireContent(crc32(data.subarray(offset + 4, next - 4)) === data.readUInt32BE(next - 4));
    if (offset === 8) {
      requireContent(
        tag === "IHDR" &&
          size === 13 &&
          chunk.readUInt32BE(0) === width &&
          chunk.readUInt32BE(4) === height &&
          chunk[8] === 8 &&
          (chunk[9] === 2 || chunk[9] === 6) &&
          chunk.readUIntBE(10, 3) === 0,
      );
      channels = chunk[9] === 2 ? 3 : 4;
    } else if (tag === "sRGB") {
      requireContent(!srgb && !blocks.length && size === 1 && chunk[0] === 0);
      srgb = true;
    } else if (tag === "IDAT") {
      requireContent(size > 0);
      blocks.push(chunk);
    } else {
      requireContent(tag === "IEND" && size === 0 && blocks.length > 0);
      end = true;
    }
    offset = next;
  }
  requireContent(end);
  const stride = width * channels,
    limit = height * (1 + stride);
  const compressed = Buffer.concat(blocks);
  const inflated = inflateSync(compressed, { maxOutputLength: limit, info: true }) as unknown as {
    buffer: Buffer;
    engine: { bytesWritten: number };
  };
  requireContent(
    inflated.buffer.length === limit && inflated.engine.bytesWritten === compressed.length,
  );
  const bytes = inflated.buffer;
  const rgb = Buffer.alloc(width * height * 3);
  let out = 0;
  for (let row = 0; row < height; row++) {
    const start = (stride + 1) * row;
    const filter = bytes.readUInt8(start);
    requireContent(filter <= 4);
    for (let x = 0; x < stride; x++) {
      const cur = start + 1 + x;
      const a = x >= channels ? bytes.readUInt8(cur - channels) : 0;
      const b = row > 0 ? bytes.readUInt8(cur - stride - 1) : 0;
      const c = row > 0 && x >= channels ? bytes.readUInt8(cur - stride - 1 - channels) : 0;
      const prediction =
        filter === 0
          ? 0
          : filter === 1
            ? a
            : filter === 2
              ? b
              : filter === 3
                ? (a + b) >>> 1
                : paeth(a, b, c);
      const value = (bytes.readUInt8(cur) + prediction) & 255;
      bytes[cur] = value;
      if (x % channels === 3) requireContent(value === 255);
      else rgb[out++] = value;
    }
  }
  requireContent(sha256(rgb) === rule.pixels);
}
function paeth(a: number, b: number, c: number) {
  const p = a + b - c;
  const da = Math.abs(p - a),
    db = Math.abs(p - b),
    dc = Math.abs(p - c);
  if (da <= db && da <= dc) return a;
  return db <= dc ? b : c;
}

export function checkedBytes(chunks: Iterable<Uint8Array>, rule: ContentRule) {
  const limit = objectLimit[rule.type];
  requireContent(Number.isSafeInteger(limit));
  let length = 0;
  const parts: Buffer[] = [];
  for (const chunk of chunks) {
    requireContent(chunk instanceof Uint8Array && chunk.byteLength <= limit - length);
    if (chunk.byteLength) {
      parts.push(Buffer.from(chunk));
      length += chunk.byteLength;
    }
  }
  requireContent(length > 0);
  const data = Buffer.concat(parts, length);
  if (rule.type === "download") {
    requireContent(data.length === rule.length && sha256(data) === rule.digest);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    requireContent(!text.includes("\0") && text.trim().length > 0);
  } else checkPng(data, rule);
  return data;
}
