// Draws public/icons/badge-96.png, the small status bar icon for push
// notifications. Android uses only its transparency, so it is a flat white Z on
// a transparent background, traced from the Z in icon-512.png.
// Run from frontend/: node scripts/make-badge.mjs
import fs from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';

const SIZE = 96;
const MARGIN = 4;
const SAMPLES = 8; // per axis, for smooth edges
// Outline in icon-512.png pixels.
const Z = [[55, 135], [127, 97], [456, 95], [195, 378], [456, 376], [360, 426], [55, 427], [318, 137]];

const xs = Z.map((p) => p[0]);
const ys = Z.map((p) => p[1]);
const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
const scale = (SIZE - 2 * MARGIN) / Math.max(x1 - x0, y1 - y0);
const points = Z.map(([x, y]) => [(x - (x0 + x1) / 2) * scale + SIZE / 2, (y - (y0 + y1) / 2) * scale + SIZE / 2]);

function inside(x, y) {
  let hit = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

const rows = Buffer.alloc(SIZE * (1 + SIZE * 4)); // each row starts with filter byte 0
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let n = 0;
    for (let sy = 0; sy < SAMPLES; sy++) {
      for (let sx = 0; sx < SAMPLES; sx++) {
        if (inside(x + (sx + 0.5) / SAMPLES, y + (sy + 0.5) / SAMPLES)) n++;
      }
    }
    const at = y * (1 + SIZE * 4) + 1 + x * 4;
    rows.fill(255, at, at + 3);
    rows[at + 3] = Math.round((255 * n) / SAMPLES ** 2);
  }
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

const header = Buffer.alloc(13);
header.writeUInt32BE(SIZE, 0);
header.writeUInt32BE(SIZE, 4);
header.set([8, 6, 0, 0, 0], 8); // 8 bits per channel, RGBA

fs.writeFileSync(
  new URL('../public/icons/badge-96.png', import.meta.url),
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]),
);
