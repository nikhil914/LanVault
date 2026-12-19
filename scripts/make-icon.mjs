// Draws the LanVault app icon (a vault door on a blue tile) and writes
// assets/icon.png. Run with: node scripts/make-icon.mjs
import fs from 'node:fs';
import zlib from 'node:zlib';

const SIZE = 512;
const px = new Uint8Array(SIZE * SIZE * 4);

function blend(x, y, [r, g, b], alpha) {
  if (alpha <= 0) return;
  const i = (y * SIZE + x) * 4;
  const a = Math.min(1, alpha);
  const base = px[i + 3] / 255;
  const out = a + base * (1 - a);
  px[i] = Math.round((r * a + px[i] * base * (1 - a)) / out);
  px[i + 1] = Math.round((g * a + px[i + 1] * base * (1 - a)) / out);
  px[i + 2] = Math.round((b * a + px[i + 2] * base * (1 - a)) / out);
  px[i + 3] = Math.round(out * 255);
}

function roundedRectDistance(x, y, inset, radius) {
  const half = SIZE / 2 - inset;
  const dx = Math.max(Math.abs(x - SIZE / 2) - (half - radius), 0);
  const dy = Math.max(Math.abs(y - SIZE / 2) - (half - radius), 0);
  return Math.hypot(dx, dy) - radius;
}

const blue = [37, 99, 235];
const white = [255, 255, 255];
const c = SIZE / 2;

for (let y = 0; y < SIZE; y += 1) {
  for (let x = 0; x < SIZE; x += 1) {
    const px0 = x + 0.5;
    const py0 = y + 0.5;
    blend(x, y, blue, 0.5 - roundedRectDistance(px0, py0, 16, 96));
    const r = Math.hypot(px0 - c, py0 - c);
    blend(x, y, white, 0.5 - Math.abs(r - 150) + 14);
    blend(x, y, white, 0.5 - (r - 34));
    const angle = Math.atan2(py0 - c, px0 - c);
    for (let k = 0; k < 3; k += 1) {
      const spoke = angle - (k * Math.PI) / 3;
      const along = r * Math.cos(spoke);
      const across = Math.abs(r * Math.sin(spoke));
      if (Math.abs(along) > 34 && Math.abs(along) < 112) blend(x, y, white, 0.5 - (across - 9));
    }
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let v = n;
  for (let k = 0; k < 8; k += 1) v = v & 1 ? 0xedb88320 ^ (v >>> 1) : v >>> 1;
  return v >>> 0;
});
function crc32(buf) {
  let v = 0xffffffff;
  for (const byte of buf) v = crcTable[(v ^ byte) & 0xff] ^ (v >>> 8);
  return (v ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
for (let y = 0; y < SIZE; y += 1) {
  raw[y * (SIZE * 4 + 1)] = 0;
  Buffer.from(px.buffer, y * SIZE * 4, SIZE * 4).copy(raw, y * (SIZE * 4 + 1) + 1);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8;
ihdr[9] = 6;
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0))
]);
fs.mkdirSync('assets', { recursive: true });
fs.writeFileSync('assets/icon.png', png);
console.log(`assets/icon.png ${png.length} bytes`);
