import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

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
  // Engineering gate first (unless skipped by --assertions-only)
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

  check("utf8-braille-default-and-apple-compat", () => {
    const { TerminalDetector, RendererSelector, BrailleRenderer } = mod;
    const plainUtf8 = new TerminalDetector({ LANG: "en_US.UTF-8", TERM: "xterm" }).detect();
    assert.equal(plainUtf8.supportsUtf8, true);
    assert.equal(plainUtf8.supportsBraille, true);

    const wt = new TerminalDetector({ WT_SESSION: "wt-1" }).detect();
    assert.equal(wt.supportsBraille, true);

    const apple = new TerminalDetector({
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      TERM_PROGRAM: "Apple_Terminal",
    }).detect();
    assert.equal(apple.supportsBraille, false);

    const selector = new RendererSelector(
      new TerminalDetector({ LANG: "en_US.UTF-8", TERM: "xterm" }),
    );
    assert.equal(selector.selectBest().getName(), "braille");

    const braille = new BrailleRenderer();
    assert.equal(braille.getMetadata().minScore, 80);
  });

  check("ink-hud-overrides-and-zero-warn", () => {
    const { TerminalDetector, RendererSelector } = mod;
    const warnCalls = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnCalls.push(args.join(" "));
    try {
      const forcedOff = new TerminalDetector({
        LANG: "en_US.UTF-8",
        TERM_PROGRAM: "iTerm.app",
        INK_HUD_BRAILLE: "0",
      });
      assert.equal(forcedOff.detect().supportsBraille, false);
      assert.equal(new RendererSelector(forcedOff).selectBest().getName(), "block");

      const forcedOn = new TerminalDetector({
        LANG: "en_US.UTF-8",
        TERM_PROGRAM: "Apple_Terminal",
        INK_HUD_BRAILLE: "1",
      });
      assert.equal(forcedOn.detect().supportsBraille, true);

      const forcedBlock = new TerminalDetector({
        LANG: "en_US.UTF-8",
        TERM_PROGRAM: "iTerm.app",
        INK_HUD_RENDERER: "block",
      });
      assert.equal(new RendererSelector(forcedBlock).selectBest().getName(), "block");

      assert.equal(typeof forcedOn.getDiagnostics, "function");
      const diag = forcedOn.getDiagnostics();
      assert.ok(diag && typeof diag === "object");
      assert.ok(diag.capabilities && typeof diag.capabilities.supportsBraille === "boolean");
      assert.ok(Array.isArray(diag.reasons));
      assert.ok(diag.recommendedRenderer === "braille" || diag.recommendedRenderer === "block");
    } finally {
      console.warn = origWarn;
    }
    assert.equal(warnCalls.length, 0, `Unexpected console.warn calls: ${warnCalls.join("; ")}`);
  });

  check("image-protocol-routing-and-overrides", () => {
    const { detectImageProtocol } = mod;
    assert.equal(detectImageProtocol({ TERM: "xterm-ghostty" }), "kitty");
    assert.equal(detectImageProtocol({ TERM: "wezterm" }), "kitty");
    assert.equal(detectImageProtocol({ TERM_PROGRAM: "WezTerm" }), "kitty");
    assert.equal(detectImageProtocol({ TERM_PROGRAM: "Ghostty" }), "kitty");
    assert.equal(detectImageProtocol({ INK_HUD_IMAGE_PROTOCOL: "kitty" }), "kitty");
    assert.equal(detectImageProtocol({ INK_HUD_IMAGE_PROTOCOL: "iterm2" }), "iterm2");
    assert.equal(
      detectImageProtocol({ KITTY_WINDOW_ID: "1", INK_HUD_IMAGE_PROTOCOL: "none" }),
      null,
    );
    assert.equal(
      detectImageProtocol({ TMUX: "/tmp/tmux-1", INK_HUD_IMAGE_PROTOCOL: "kitty" }),
      "kitty",
    );
    assert.equal(detectImageProtocol({ INKHU_IMAGE_PROTOCOL: "iterm2" }), "iterm2");
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\nS1 Summary: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
