/**
 * Generates simple placeholder icons (16/32/48/128) as PNG
 * Uses raw PNG encoding without dependencies - gradient circle with 譯 glyph feel
 * Run: node assets/icons/generate-icons.js
 */

import { writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import zlib from 'zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Simple PNG encoder (no deps)
function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, pixels) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA

  // Raw image data with filter bytes
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter none
    pixels.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }

  const idat = zlib.deflateSync(raw);

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function generateIcon(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const center = (size - 1) / 2;
  const radius = size / 2 - 1;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const dx = x - center;
      const dy = y - center;
      const dist = Math.sqrt(dx * dx + dy * dy);

      if (dist <= radius) {
        // Indigo→purple gradient (like the brand)
        const t = (dx + dy + size) / (2 * size);
        const r = Math.round(79 + (124 - 79) * t);
        const g = Math.round(70 + (58 - 70) * t);
        const b = Math.round(229 + (173 - 229) * t);

        // Anti-aliasing on edge
        const alpha = dist > radius - 1 ? Math.round(255 * (radius - dist)) : 255;

        // Draw a simple "文" character approximation (horizontal + vertical strokes)
        const strokeW = Math.max(1, size / 16);
        const inGlyph =
          // Horizontal bars
          (Math.abs(y - size * 0.3) < strokeW && x > size * 0.2 && x < size * 0.8) ||
          (Math.abs(y - size * 0.7) < strokeW && x > size * 0.25 && x < size * 0.75) ||
          // Vertical center
          (Math.abs(x - size * 0.5) < strokeW && y > size * 0.25 && y < size * 0.75) ||
          // Diagonal dot
          (Math.abs((x - size * 0.3) - (size * 0.15 - y + size * 0.35) * 0.5) < strokeW &&
            y > size * 0.15 && y < size * 0.45 && x > size * 0.2 && x < size * 0.45);

        if (inGlyph) {
          pixels[idx] = 255;
          pixels[idx + 1] = 255;
          pixels[idx + 2] = 255;
          pixels[idx + 3] = alpha;
        } else {
          pixels[idx] = r;
          pixels[idx + 1] = g;
          pixels[idx + 2] = b;
          pixels[idx + 3] = alpha;
        }
      } else {
        pixels[idx + 3] = 0; // transparent
      }
    }
  }

  return encodePng(size, size, pixels);
}

for (const size of [16, 32, 48, 128]) {
  const png = generateIcon(size);
  writeFileSync(join(__dirname, `icon${size}.png`), png);
  console.log(`Generated icon${size}.png (${png.length} bytes)`);
}