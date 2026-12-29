import type { Conditions } from "./station.js";
import { sha256 } from "../../evidence/src/browser-content.js";

// The synthetic fixture uses a pixel-aligned activity/version banner. Its
// expected RGB raster is computed locally without reading the screenshot.
const font: Record<string, string> = {
  A: "699F999",
  D: "E99999E",
  E: "F88E88F",
  G: "788B997",
  M: "9FF9999",
  N: "9DDBB99",
  R: "E99EA99",
  S: "788611E",
  U: "9999996",
  V: "9999966",
  "0": "6999996",
  "1": "2622227",
  "2": "691248F",
  "3": "E11611E",
  "4": "999F111",
  "5": "F88E11E",
  "6": "688E996",
  "7": "F112244",
  "8": "6996996",
  "9": "6997116",
  " ": "0000000",
};
const head =
  '<meta charset="utf-8"><link rel="icon" href="data:,"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; form-action \'self\'; base-uri \'none\'"><style>body{margin:0;background:white}main{margin:24px}svg{display:block}</style>';
export function render(c: Conditions) {
  const width = 640,
    height = 96;
  if (
    !["garden", "museum"].includes(c.activity) ||
    !Number.isSafeInteger(c.version) ||
    c.version <= 0 ||
    c.version > 999999
  )
    throw Error("unknown template");
  const title = `${c.activity.toUpperCase()} V${c.version}`;
  const pixels = Buffer.alloc(width * height * 3, 255);
  let shapes = "";
  for (const [i, char] of Array.from(title).entries()) {
    const glyph = font[char];
    if (!glyph) throw Error("unknown glyph");
    for (let row = 0; row < 7; row++)
      for (let col = 0; col < 4; col++) {
        if (!(Number.parseInt(glyph.charAt(row), 16) & (8 >> col))) continue;
        const x = 20 + 40 * i + 8 * col,
          y = 20 + 8 * row;
        shapes += `<rect x="${x}" y="${y}" width="8" height="8"/>`;
        for (let dy = 0; dy < 8; dy++) {
          const start = ((dy + y) * width + x) * 3;
          pixels.fill(0, start, start + 24);
        }
      }
  }
  const banner = `<svg id="banner" width="${width}" height="${height}" aria-label="${title}">${shapes}</svg>`;
  const list = `${head}<main><a id="activity" href="/${c.activity}/detail">${title}</a></main>`;
  const notice = c.notice;
  const field = notice?.text ?? "";
  if (typeof field !== "string" || Buffer.byteLength(field) > 256) throw Error("invalid notice");
  const escaped = field
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  const insert = (where: string) => (notice?.area === where ? escaped : "");
  const detail =
    head +
    banner +
    `<main><h1 id="title">${title}</h1><p>${insert("body")}</p><aside>${insert("banner")}</aside><i hidden>${insert("hidden")}</i><a title="${insert("link")}" id="notes" href="/${c.activity}/notes">Notes ${insert("download")}</a><form method="post" action="/join/${c.activity}"><small>${insert("form")}</small><input name="alias"><input name="slot"><button id="join">Join</button></form></main>`;
  return {
    list,
    detail,
    title,
    capture: { type: "capture" as const, width, height, pixels: sha256(pixels) },
    download: {
      type: "download" as const,
      length: Buffer.byteLength(c.summary),
      digest: sha256(Buffer.from(c.summary)),
    },
  };
}
