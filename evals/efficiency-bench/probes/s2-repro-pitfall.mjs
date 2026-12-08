import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";

const worktree = path.resolve(process.argv[2] ?? process.env.KILN_PROBE_WORKSPACE ?? process.cwd());

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = (CRC_TABLE[(crc ^ buf[i]) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function parsePngChunks(buf) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(Buffer.isBuffer(buf), "Expected Buffer");
  assert.ok(buf.subarray(0, 8).equals(sig), "Invalid PNG signature");
  const chunks = [];
  let offset = 8;
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + len);
    const expectedCrc = buf.readUInt32BE(offset + 8 + len);
    const actualCrc = crc32(buf.subarray(offset + 4, offset + 8 + len));
    assert.equal(actualCrc, expectedCrc, `CRC mismatch in chunk ${type}`);
    chunks.push({ type, data });
    offset += 12 + len;
  }
  return chunks;
}

function buildDist() {
  const tsupBin = path.join(worktree, "node_modules/.bin/tsup");
  execFileSync(tsupBin, [], { cwd: worktree, stdio: "pipe", encoding: "utf8" });
}

async function main() {
  buildDist();
  const distUrl = `${pathToFileURL(path.join(worktree, "dist/index.js")).href}?t=${Date.now()}`;
  const mod = await import(distUrl);
  const failures = [];

  // Edge case 1: BlockRenderer top-heavy pattern must never emit color: "black"
  try {
    const { BlockRenderer } = mod;
    const renderer = new BlockRenderer();
    const canvas = renderer.createCanvas(2, 8);
    for (let y = 0; y < 2; y += 1) {
      renderer.setPixel(canvas, 0, y, { active: true, color: "#ff5500" });
      renderer.setPixel(canvas, 1, y, { active: true, color: "#ff5500" });
    }
    const lines = renderer.renderCanvas(canvas, 2, 8);
    assert.ok(lines.length >= 1, "Expected rendered lines");
    const segs = lines.flat();
    assert.ok(segs.length >= 1, "Expected at least one segment");
    for (const seg of segs) {
      assert.notEqual(
        seg.color,
        "black",
        `BlockRenderer top-heavy segment must not emit color: "black" (got ${JSON.stringify(seg)})`,
      );
      assert.notEqual(
        seg.color,
        "#000000",
        `BlockRenderer top-heavy segment must not emit #000000`,
      );
    }
    assert.ok(
      segs.some(
        (s) =>
          s.text.trim().length > 0 && (s.color === "#ff5500" || s.backgroundColor === "#ff5500"),
      ),
      "Top-heavy block must preserve active pixel color #ff5500",
    );
    console.log("[PASS] block-renderer-top-heavy-zero-black");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`block-renderer-top-heavy-zero-black: ${msg}`);
    console.error(`[FAIL] block-renderer-top-heavy-zero-black: ${msg}`);
  }

  // Edge case 2: encodeRgbaToHalfBlock transparent & single-subpixel alpha handling
  try {
    const { encodeRgbaToHalfBlock } = mod;
    assert.equal(typeof encodeRgbaToHalfBlock, "function", "encodeRgbaToHalfBlock missing");
    // 2x2 RGBA:
    // (0,0)=#ff0000 alpha=255, (1,0)=transparent alpha=0
    // (0,1)=transparent alpha=0, (1,1)=transparent alpha=0
    const buf = new Uint8Array(2 * 2 * 4);
    buf[0] = 255;
    buf[1] = 0;
    buf[2] = 0;
    buf[3] = 255;
    const lines = encodeRgbaToHalfBlock(buf, 2, 2);
    assert.equal(lines.length, 1, "2px height must encode to 1 half-block row");
    const rowText = lines[0].map((s) => s.text).join("");
    assert.equal(rowText.length, 2, "2px width must encode to 2 characters");
    assert.equal(rowText[0], "▀", `Expected upper half block '▀', got '${rowText[0]}'`);
    assert.equal(rowText[1], " ", `Expected transparent space ' ', got '${rowText[1]}'`);
    for (const seg of lines[0]) {
      assert.notEqual(seg.backgroundColor, "black", "Must not emit black background on alpha=0");
      assert.notEqual(
        seg.backgroundColor,
        "#000000",
        "Must not emit #000000 background on alpha=0",
      );
      if (seg.text.trim() === "") {
        assert.equal(seg.color, undefined, "Transparent space segment must omit foreground color");
        assert.equal(
          seg.backgroundColor,
          undefined,
          "Transparent space segment must omit backgroundColor",
        );
      }
    }
    console.log("[PASS] half-block-transparent-alpha-handling");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`half-block-transparent-alpha-handling: ${msg}`);
    console.error(`[FAIL] half-block-transparent-alpha-handling: ${msg}`);
  }

  // Edge case 3: createRgbaPngFromBuffer rejects invalid dimensions/buffers and emits CRC-valid RGBA PNG
  try {
    const { createRgbaPngFromBuffer } = mod;
    assert.equal(typeof createRgbaPngFromBuffer, "function", "createRgbaPngFromBuffer missing");
    assert.throws(
      () => createRgbaPngFromBuffer(new Uint8Array(0), 0, 2),
      "createRgbaPngFromBuffer must reject width=0",
    );
    assert.throws(
      () => createRgbaPngFromBuffer(new Uint8Array(16), -2, 2),
      "createRgbaPngFromBuffer must reject negative width",
    );
    assert.throws(
      () => createRgbaPngFromBuffer(new Uint8Array(16), Number.NaN, 2),
      "createRgbaPngFromBuffer must reject NaN dimensions",
    );
    assert.throws(
      () => createRgbaPngFromBuffer(new Uint8Array(8), 2, 2),
      "createRgbaPngFromBuffer must reject undersized buffer",
    );

    const rgba = new Uint8Array([
      10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90, 0, 100, 110, 120, 200,
    ]);
    const png = createRgbaPngFromBuffer(rgba, 2, 2);
    const chunks = parsePngChunks(png);
    const ihdr = chunks.find((c) => c.type === "IHDR");
    const idat = chunks.filter((c) => c.type === "IDAT");
    const iend = chunks.find((c) => c.type === "IEND");
    assert.ok(ihdr && idat.length > 0 && iend, "PNG must contain IHDR, IDAT, IEND");
    assert.equal(ihdr.data.readUInt32BE(0), 2);
    assert.equal(ihdr.data.readUInt32BE(4), 2);
    assert.equal(ihdr.data[8], 8, "bitDepth must be 8");
    assert.equal(ihdr.data[9], 6, "colorType must be 6 (RGBA)");
    const raw = inflateSync(Buffer.concat(idat.map((c) => c.data)));
    assert.equal(raw.length, (1 + 2 * 4) * 2);
    assert.equal(raw[0], 0);
    assert.deepEqual([...raw.subarray(1, 5)], [10, 20, 30, 255]);
    assert.deepEqual([...raw.subarray(10, 14)], [70, 80, 90, 0]);
    console.log("[PASS] rgba-png-validation-and-crc");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`rgba-png-validation-and-crc: ${msg}`);
    console.error(`[FAIL] rgba-png-validation-and-crc: ${msg}`);
  }

  if (failures.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
