import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";

interface DecodedCornerAlpha {
  width: number;
  height: number;
  colorType: number;
  corners: [number, number, number, number];
  centerAlpha: number;
}

function readPngAlphaSummary(buf: Buffer): DecodedCornerAlpha {
  expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25]!;
  expect(bitDepth).toBe(8);

  const idatChunks: Buffer[] = [];
  let pos = 8;
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("latin1");
    if (type === "IDAT") {
      idatChunks.push(buf.subarray(pos + 8, pos + 8 + len));
    }
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  let prev = Buffer.alloc(stride);
  let topRow = Buffer.alloc(stride);
  let centerRow = Buffer.alloc(stride);
  let bottomRow = Buffer.alloc(stride);
  const centerY = Math.floor(height / 2);

  let idx = 0;
  for (let y = 0; y < height; y++) {
    const ft = raw[idx++]!;
    const row = Buffer.from(raw.subarray(idx, idx + stride));
    idx += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp]! : 0;
      const b = prev[i]!;
      const c = i >= bpp ? prev[i - bpp]! : 0;
      if (ft === 1) row[i] = (row[i]! + a) & 0xff;
      else if (ft === 2) row[i] = (row[i]! + b) & 0xff;
      else if (ft === 3) row[i] = (row[i]! + ((a + b) >> 1)) & 0xff;
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        row[i] = (row[i]! + pr) & 0xff;
      }
    }
    if (y === 0) topRow = row;
    if (y === centerY) centerRow = row;
    if (y === height - 1) bottomRow = row;
    prev = row;
  }

  return {
    width,
    height,
    colorType,
    corners: [
      colorType === 6 ? topRow[3]! : 255,
      colorType === 6 ? topRow[(width - 1) * 4 + 3]! : 255,
      colorType === 6 ? bottomRow[3]! : 255,
      colorType === 6 ? bottomRow[(width - 1) * 4 + 3]! : 255,
    ],
    centerAlpha: colorType === 6 ? centerRow[Math.floor(width / 2) * 4 + 3]! : 255,
  };
}

describe("Kiln app icon transparency", () => {
  it("ensures desktop, web, and brand squircle icons use RGBA with transparent corners", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../../..");
    const targets = [
      "apps/desktop/assets/icon.png",
      "apps/web/public/icon-512.png",
      "apps/web/public/icon-192.png",
      "assets/logo-mark.png",
    ];
    for (const rel of targets) {
      const summary = readPngAlphaSummary(fs.readFileSync(path.join(repoRoot, rel)));
      expect(summary.colorType, rel).toBe(6);
      expect(summary.corners, rel).toEqual([0, 0, 0, 0]);
      expect(summary.centerAlpha, rel).toBe(255);
    }
  });
});
