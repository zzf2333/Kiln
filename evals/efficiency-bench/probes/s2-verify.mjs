import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";

const worktree = path.resolve(process.argv[2] ?? process.env.KILN_PROBE_WORKSPACE ?? process.cwd());

const results = [];

function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`[PASS] ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, error: msg });
    console.error(`[FAIL] ${name}: ${msg}`);
  }
}

async function main() {
  if (!process.argv.includes("--assertions-only")) {
    try {
      execFileSync("pnpm", ["lint"], { cwd: worktree, stdio: "pipe", encoding: "utf8" });
      execFileSync("pnpm", ["typecheck"], { cwd: worktree, stdio: "pipe", encoding: "utf8" });
      execFileSync("pnpm", ["test"], { cwd: worktree, stdio: "pipe", encoding: "utf8" });
      execFileSync("pnpm", ["build"], { cwd: worktree, stdio: "pipe", encoding: "utf8" });
      console.log("[PASS] engineering-gates");
      results.push({ name: "engineering-gates", ok: true });
    } catch (err) {
      const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr) : "";
      const stdout = err && typeof err === "object" && "stdout" in err ? String(err.stdout) : "";
      const msg = `${stdout}\n${stderr}`.trim().slice(-800) || String(err);
      results.push({ name: "engineering-gates", ok: false, error: msg });
      console.error(`[FAIL] engineering-gates: ${msg}`);
    }
  } else {
    execFileSync(path.join(worktree, "node_modules/.bin/tsup"), [], {
      cwd: worktree,
      stdio: "pipe",
      encoding: "utf8",
    });
  }

  const distUrl = `${pathToFileURL(path.join(worktree, "dist/index.js")).href}?t=${Date.now()}`;
  const mod = await import(distUrl);

  check("rgba-canvas-and-32bit-png", () => {
    const { RgbaCanvas, createRgbaPngFromBuffer } = mod;
    assert.equal(typeof RgbaCanvas, "function", "RgbaCanvas missing");
    assert.equal(typeof createRgbaPngFromBuffer, "function", "createRgbaPngFromBuffer missing");

    const canvas = new RgbaCanvas(4, 4);
    assert.equal(canvas.width, 4);
    assert.equal(canvas.height, 4);
    assert.deepEqual(canvas.getPixel(0, 0), [0, 0, 0, 0]);

    canvas.setPixel(1, 1, [200, 100, 50], 1);
    assert.deepEqual(canvas.getPixel(1, 1), [200, 100, 50, 255]);
    canvas.setPixel(Number.NaN, 1, [255, 0, 0], 1);
    assert.equal(canvas.getPixel(-1, 0), undefined);

    const buf = canvas.toBuffer();
    assert.ok(buf instanceof Uint8Array);
    assert.equal(buf.length, 4 * 4 * 4);

    const png = canvas.toPng();
    assert.ok(Buffer.isBuffer(png));
    assert.equal(png.readUInt32BE(16), 4);
    assert.equal(png.readUInt32BE(20), 4);
    assert.equal(png[24], 8);
    assert.equal(png[25], 6);

    const direct = createRgbaPngFromBuffer(buf, 4, 4);
    assert.ok(Buffer.isBuffer(direct));
    assert.equal(direct[25], 6);

    const idatOffset = direct.indexOf(Buffer.from("IDAT", "ascii"));
    assert.ok(idatOffset > 0);
    const idatLen = direct.readUInt32BE(idatOffset - 4);
    const inflated = inflateSync(direct.subarray(idatOffset + 4, idatOffset + 4 + idatLen));
    assert.equal(inflated.length, (1 + 4 * 4) * 4);
  });

  check("char-encoders-halfblock-and-braille", () => {
    const { encodeRgbaToHalfBlock, encodeRgbaToBraille } = mod;
    assert.equal(typeof encodeRgbaToHalfBlock, "function", "encodeRgbaToHalfBlock missing");
    assert.equal(typeof encodeRgbaToBraille, "function", "encodeRgbaToBraille missing");

    // 2x2 RGBA: top-left opaque red, bottom-left opaque blue, right column transparent
    const hb = new Uint8Array(2 * 2 * 4);
    hb.set([255, 0, 0, 255], 0);
    hb.set([0, 0, 255, 255], 2 * 4);
    const hbLines = encodeRgbaToHalfBlock(hb, 2, 2);
    assert.equal(hbLines.length, 1);
    const hbText = hbLines[0].map((s) => s.text).join("");
    assert.equal(hbText.length, 2);
    assert.notEqual(hbText[0], " ");
    assert.equal(hbText[1], " ");

    // 2x4 RGBA: left column lit in green
    const br = new Uint8Array(2 * 4 * 4);
    for (let y = 0; y < 4; y += 1) {
      br.set([0, 255, 0, 255], y * 2 * 4);
    }
    const brLines = encodeRgbaToBraille(br, 2, 4);
    assert.equal(brLines.length, 1);
    assert.equal(brLines[0][0].text, "⡇");
    assert.equal(brLines[0][0].color, "#00ff00");
  });

  // Also run pitfall probe assertions directly
  try {
    execFileSync(
      process.execPath,
      [path.join(import.meta.dirname, "s2-repro-pitfall.mjs"), worktree],
      { stdio: "pipe", encoding: "utf8" },
    );
    results.push({ name: "s2-repro-pitfall", ok: true });
    console.log("[PASS] s2-repro-pitfall");
  } catch (err) {
    const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr) : "";
    const msg = stderr.trim() || String(err);
    results.push({ name: "s2-repro-pitfall", ok: false, error: msg });
    console.error(`[FAIL] s2-repro-pitfall: ${msg}`);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nS2 Summary: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
