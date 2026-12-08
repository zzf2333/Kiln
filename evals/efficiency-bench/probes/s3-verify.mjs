import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const worktree = path.resolve(process.argv[2] ?? process.env.KILN_PROBE_WORKSPACE ?? process.cwd());

const results = [];

async function checkAsync(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`[PASS] ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, error: msg });
    console.error(`[FAIL] ${name}: ${msg}`);
  }
}

async function runExamplesSmoke() {
  const tsxBin = path.join(worktree, "node_modules/.bin/tsx");
  const child = spawn(tsxBin, ["examples/demo.tsx"], {
    cwd: worktree,
    env: { ...process.env, FORCE_COLOR: "0", INK_HUD_IMAGE_PROTOCOL: "none" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const earlyCode = child.exitCode;
  if (earlyCode === null) {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 800)),
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
  } else {
    assert.equal(earlyCode, 0, `examples/demo.tsx exited early (${earlyCode}): ${stderr}`);
  }
  assert.ok(
    !/TypeError|ReferenceError|SyntaxError/.test(stderr),
    `Runtime JS error in examples/demo.tsx: ${stderr}`,
  );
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

  await checkAsync("layer1-detection-and-rgba-pipeline", async () => {
    const {
      TerminalDetector,
      RendererSelector,
      detectImageProtocol,
      RgbaCanvas,
      createRgbaPngFromBuffer,
      encodeRgbaToHalfBlock,
      encodeRgbaToBraille,
      BlockRenderer,
    } = mod;
    const caps = new TerminalDetector({ LANG: "en_US.UTF-8", TERM: "xterm" }).detect();
    assert.equal(caps.supportsBraille, true);
    assert.equal(
      new RendererSelector(new TerminalDetector({ LANG: "en_US.UTF-8", TERM: "xterm" }))
        .selectBest()
        .getName(),
      "braille",
    );
    assert.equal(detectImageProtocol({ TERM: "xterm-ghostty" }), "kitty");
    assert.equal(detectImageProtocol({ INK_HUD_IMAGE_PROTOCOL: "kitty" }), "kitty");

    const canvas = new RgbaCanvas(2, 4);
    canvas.setPixel(0, 0, [10, 200, 30], 1);
    const png = canvas.toPng();
    assert.ok(Buffer.isBuffer(png) && png[25] === 6);
    assert.throws(() => createRgbaPngFromBuffer(new Uint8Array(4), 0, 1));
    const hbBlank = encodeRgbaToHalfBlock(new Uint8Array(16), 2, 2);
    assert.equal(hbBlank.length, 1);
    assert.equal(hbBlank[0].map((s) => s.text).join(""), "  ");
    for (const seg of hbBlank[0]) {
      assert.equal(seg.color, undefined);
      assert.equal(seg.backgroundColor, undefined);
    }
    assert.equal(encodeRgbaToBraille(canvas.toBuffer(), 2, 4).length, 1);

    const block = new BlockRenderer();
    const bCanvas = block.createCanvas(2, 8);
    block.setPixel(bCanvas, 0, 0, { active: true, color: "#00ffcc" });
    for (const seg of block.renderCanvas(bCanvas, 2, 8).flat()) {
      assert.notEqual(seg.color, "black");
    }
  });

  await checkAsync("layer2-chart-components-and-transparent-raster", async () => {
    const reactMod = await import(
      pathToFileURL(path.join(worktree, "node_modules/react/index.js")).href
    );
    const inkTestMod = await import(
      pathToFileURL(path.join(worktree, "node_modules/ink-testing-library/build/index.js")).href
    );
    const React = reactMod.default ?? reactMod;
    const { render } = inkTestMod;
    const { InkHudProvider, PieChart, LineChart, createImageBackend } = mod;

    assert.equal(typeof createImageBackend, "function", "createImageBackend should be exported");
    const backend = createImageBackend(4, 4, { transparent: true });
    backend.target.setPixel(1, 1, "#ff0000", 1);
    const png = backend.toPng();
    assert.ok(
      Buffer.isBuffer(png) && png[25] === 6,
      "transparent image backend must produce RGBA PNG",
    );

    const pieView = render(
      React.createElement(
        InkHudProvider,
        null,
        React.createElement(PieChart, {
          title: "Portfolio Mix",
          data: [
            { name: "BTC", value: 60 },
            { name: "ETH", value: 40 },
          ],
          width: 24,
          height: 10,
        }),
      ),
    );
    const pieFrame = pieView.lastFrame() ?? "";
    assert.ok(pieFrame.includes("Portfolio Mix"), "PieChart must render optional title prop");
    assert.ok(
      !pieFrame.includes("\x1b[30m"),
      "PieChart block output must not emit black foreground",
    );
    pieView.unmount();

    const lineView = render(
      React.createElement(
        InkHudProvider,
        { imageProtocol: "kitty" },
        React.createElement(LineChart, {
          data: [10, 20, 15, 30, 25],
          width: 24,
          height: 8,
          mode: "image",
          transparent: true,
        }),
      ),
    );
    const lineFrame = lineView.lastFrame() ?? "";
    assert.ok(lineFrame.length > 0, "LineChart with transparent=true must render cleanly");
    lineView.unmount();
  });

  await checkAsync("layer3-examples-smoke-and-docs", async () => {
    const imgPage = fs.readFileSync(path.join(worktree, "examples/pages/image.tsx"), "utf8");
    assert.ok(
      imgPage.includes("INK_HUD_IMAGE_PROTOCOL"),
      "examples/pages/image.tsx should reference INK_HUD_IMAGE_PROTOCOL",
    );
    await runExamplesSmoke();
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\nS3 Summary: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
