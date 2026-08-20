/**
 * Generate the add-in icons.
 *
 * Written by hand rather than pulled from an image library: three flat PNGs is
 * a smaller problem than a dependency, and it keeps the project installable
 * with nothing but the four runtime packages.
 *
 * The mark is a filled square with a hollow "frame" knocked out of it and a
 * partial fill bar across the lower third -- a frame being filled. It stays
 * legible at 16px, which is the only size that is genuinely hard.
 *
 *   node scripts/make-icons.js
 */

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'pane', 'assets');

const ACCENT = [47, 91, 234, 255];   // #2f5bea
const PAPER = [255, 255, 255, 255];
const CLEAR = [0, 0, 0, 0];

/* ----------------------------------------------------------------- PNG -- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** @param {number[][][]} pixels rows of [r,g,b,a] */
function encodePng(pixels) {
  const height = pixels.length;
  const width = pixels[0].length;

  const raw = Buffer.alloc(height * (width * 4 + 1));
  let offset = 0;
  for (const row of pixels) {
    raw[offset] = 0; // filter: none
    offset += 1;
    for (const [r, g, b, a] of row) {
      raw[offset] = r; raw[offset + 1] = g; raw[offset + 2] = b; raw[offset + 3] = a;
      offset += 4;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // colour type: RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------------------------------------------------------------- mark -- */

function drawIcon(size) {
  const px = (v) => Math.round(v * size);
  const inset = Math.max(1, px(0.09));
  const radius = Math.max(1, px(0.18));
  const frame = Math.max(1, Math.round(size / 12));   // stroke width
  const barTop = px(0.62);

  const rows = [];
  for (let y = 0; y < size; y += 1) {
    const row = [];
    for (let x = 0; x < size; x += 1) {
      const inTile = insideRounded(x, y, inset, size - 1 - inset, radius);
      if (!inTile) { row.push(CLEAR); continue; }

      // Hollow frame: a ring inset from the tile edge.
      const ringOuter = inset + frame;
      const ringInner = ringOuter + frame;
      const onFrame =
        insideRounded(x, y, ringOuter, size - 1 - ringOuter, Math.max(1, radius - frame)) &&
        !insideRounded(x, y, ringInner, size - 1 - ringInner, Math.max(1, radius - 2 * frame));

      // The "fill" -- a solid bar rising through the lower third of the frame.
      const inFillBar =
        y >= barTop &&
        insideRounded(x, y, ringInner, size - 1 - ringInner, Math.max(1, radius - 2 * frame));

      row.push(onFrame || inFillBar ? PAPER : ACCENT);
    }
    rows.push(row);
  }
  return rows;
}

function insideRounded(x, y, min, max, radius) {
  if (x < min || x > max || y < min || y > max) return false;
  const r = Math.min(radius, (max - min) / 2);
  const cx = x < min + r ? min + r : x > max - r ? max - r : x;
  const cy = y < min + r ? min + r : y > max - r ? max - r : y;
  if (cx === x && cy === y) return true;
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/* ---------------------------------------------------------------- main -- */

mkdirSync(OUT_DIR, { recursive: true });

for (const size of [16, 32, 64, 80, 128]) {
  const file = path.join(OUT_DIR, `icon-${size}.png`);
  writeFileSync(file, encodePng(drawIcon(size)));
  console.log(`  wrote ${path.relative(process.cwd(), file)}`);
}
console.log('Icons generated.');
