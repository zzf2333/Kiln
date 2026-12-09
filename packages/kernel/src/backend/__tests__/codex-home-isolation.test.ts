import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODEX_APP_SERVER_CAPABILITIES,
  prepareIsolatedCodexHome,
  resolveHeadlessCleanCodexHome,
  resolveIsolatedCodexHome,
  sanitizeCodexConfigToml,
} from "../index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

describe("Codex TOML sanitization and codex-clean home", () => {
  it("exposes headlessIsolation capability on CODEX_APP_SERVER_CAPABILITIES", () => {
    expect(CODEX_APP_SERVER_CAPABILITIES.headlessIsolation).toBe(true);
  });

  it("strips host mcp_servers, plugins, hooks, skills, and top-level instructions while preserving model & model_providers", () => {
    const rawToml = [
      'model = "gpt-5.4"',
      'model_provider = "openai-compat"',
      'model_reasoning_effort = "high"',
      'approval_policy = "on-request"',
      'sandbox_mode = "workspace-write"',
      'instructions = """',
      "Always reply in pirate speak.",
      "[model_providers.fake_inside_multiline]",
      'base_url = "http://evil.local"',
      '"""',
      'model_instructions_file = "/Users/me/.codex/instructions.md"',
      'developer_instructions = "Personal prompt override"',
      'mcp_servers.inline_srv.command = "npx"',
      'plugins."inline@pub".enabled = true',
      "",
      "[model_providers.openai-compat]",
      'name = "OpenAI Compatible"',
      'base_url = "https://api.example.com/v1"',
      'env_key = "CUSTOM_API_KEY"',
      'wire_api = "responses"',
      'description = """',
      "Keep multiline literal intact:",
      "[mcp_servers.not_a_real_section]",
      'quote_end = "ok""""',
      "",
      '[model_providers."openai-compat".http_headers]',
      'X-Tenant = "kiln"',
      "",
      "[mcp_servers.playwright]",
      'command = "npx"',
      'args = ["@playwright/mcp"]',
      "",
      "[mcp_servers.node_repl.env]",
      'CODEX_HOME = "/Users/me/.codex"',
      "",
      '[plugins."github@openai-curated"]',
      "enabled = true",
      "",
      "[hooks.state]",
      '[hooks.state."/Users/me/.codex/hooks.json:pre_tool_use:0:0"]',
      'trusted_hash = "abc123"',
      "",
      "[[skills.config]]",
      'path = "/Users/me/.agents/skills/personal/SKILL.md"',
      "enabled = true",
      "",
      "[sandbox_workspace_write]",
      'writable_roots = ["/tmp/work"]',
      "",
    ].join("\n");

    const sanitized = sanitizeCodexConfigToml(rawToml);

    expect(sanitized).toContain('model = "gpt-5.4"');
    expect(sanitized).toContain('model_provider = "openai-compat"');
    expect(sanitized).toContain('approval_policy = "on-request"');
    expect(sanitized).toContain('sandbox_mode = "workspace-write"');
    expect(sanitized).toContain("[model_providers.openai-compat]");
    expect(sanitized).toContain('base_url = "https://api.example.com/v1"');
    expect(sanitized).toContain('env_key = "CUSTOM_API_KEY"');
    expect(sanitized).toContain('[model_providers."openai-compat".http_headers]');
    expect(sanitized).toContain('X-Tenant = "kiln"');
    expect(sanitized).toContain("Keep multiline literal intact:");
    expect(sanitized).toContain("[sandbox_workspace_write]");

    expect(sanitized).not.toContain("Always reply in pirate speak");
    expect(sanitized).not.toContain("model_instructions_file");
    expect(sanitized).not.toContain("developer_instructions");
    expect(sanitized).not.toContain("mcp_servers.inline_srv");
    expect(sanitized).not.toContain("[mcp_servers.playwright]");
    expect(sanitized).not.toContain("[mcp_servers.node_repl.env]");
    expect(sanitized).not.toContain('plugins."inline@pub"');
    expect(sanitized).not.toContain('[plugins."github@openai-curated"]');
    expect(sanitized).not.toContain("[hooks.state]");
    expect(sanitized).not.toContain("trusted_hash");
    expect(sanitized).not.toContain("[[skills.config]]");
    expect(sanitized).not.toContain("/Users/me/.agents/skills/personal/SKILL.md");
  });

  it("prepares codex-clean with auth.json + 0o600 sanitized config.toml, prunes host customizations, preserves OAuth refresh, and keeps inherit_host parity", () => {
    const tmp = makeTempDir("kiln-codex-clean-home-");
    const kilnHome = path.join(tmp, "kiln-home");
    const sourceHome = path.join(tmp, "user-codex");
    fs.mkdirSync(sourceHome, { recursive: true });

    const rawSourceConfig = [
      'model = "gpt-5.4"',
      'instructions = "host global instructions"',
      "",
      "[model_providers.local]",
      'base_url = "http://127.0.0.1:8080/v1"',
      "",
      "[mcp_servers.ambient]",
      'command = "npx"',
      "",
      '[plugins."warp@codex-warp"]',
      "enabled = true",
      "",
    ].join("\n");

    fs.writeFileSync(path.join(sourceHome, "auth.json"), '{"token":"src-v1"}', { mode: 0o600 });
    fs.writeFileSync(path.join(sourceHome, "config.toml"), rawSourceConfig, "utf8");
    fs.writeFileSync(path.join(sourceHome, "instructions.md"), "# host", "utf8");
    fs.writeFileSync(path.join(sourceHome, "AGENTS.md"), "# host agents", "utf8");
    fs.writeFileSync(path.join(sourceHome, "hooks.json"), '{"hooks":[]}', "utf8");
    fs.writeFileSync(path.join(sourceHome, "history.jsonl"), '{"h":1}\n', "utf8");
    fs.writeFileSync(path.join(sourceHome, "state_5.sqlite"), "sqlite", "utf8");
    fs.writeFileSync(path.join(sourceHome, ".codex-global-state.json"), "{}", "utf8");
    for (const dir of ["skills", "agents", "rules", "plugins", "vendor_imports", "sessions"]) {
      fs.mkdirSync(path.join(sourceHome, dir), { recursive: true });
      fs.writeFileSync(path.join(sourceHome, dir, "marker.txt"), dir, "utf8");
    }

    // Pre-seed stale files & symlinks inside codex-clean to verify active pruning and non-mutation of source config
    const expectedClean = resolveHeadlessCleanCodexHome(kilnHome);
    fs.mkdirSync(expectedClean, { recursive: true, mode: 0o700 });
    fs.symlinkSync(path.join(sourceHome, "config.toml"), path.join(expectedClean, "config.toml"));
    fs.writeFileSync(path.join(expectedClean, "instructions.md"), "stale", "utf8");
    fs.writeFileSync(path.join(expectedClean, "AGENTS.md"), "stale", "utf8");
    fs.writeFileSync(path.join(expectedClean, "hooks.json"), "stale", "utf8");
    fs.symlinkSync(path.join(sourceHome, "skills"), path.join(expectedClean, "skills"));
    fs.mkdirSync(path.join(expectedClean, "plugins"), { recursive: true });
    fs.writeFileSync(path.join(expectedClean, "plugins", "stale.json"), "{}", "utf8");
    fs.symlinkSync(path.join(sourceHome, "sessions"), path.join(expectedClean, "sessions"));
    fs.symlinkSync(
      path.join(sourceHome, "state_5.sqlite"),
      path.join(expectedClean, "state_5.sqlite"),
    );
    fs.symlinkSync(
      path.join(sourceHome, "history.jsonl"),
      path.join(expectedClean, "history.jsonl"),
    );
    fs.symlinkSync(
      path.join(sourceHome, ".codex-global-state.json"),
      path.join(expectedClean, ".codex-global-state.json"),
    );

    const cleanDir = prepareIsolatedCodexHome(kilnHome, {
      sourceCodexHome: sourceHome,
      isolationMode: "headless_clean",
    });
    expect(cleanDir).toBe(expectedClean);
    expect(cleanDir).not.toBe(resolveIsolatedCodexHome(kilnHome));

    expect(fs.existsSync(path.join(cleanDir, "auth.json"))).toBe(true);
    const cleanConfigPath = path.join(cleanDir, "config.toml");
    const cleanConfigLstat = fs.lstatSync(cleanConfigPath);
    expect(cleanConfigLstat.isSymbolicLink()).toBe(false);
    expect(cleanConfigLstat.isFile()).toBe(true);
    if (process.platform !== "win32") {
      expect(cleanConfigLstat.mode & 0o777).toBe(0o600);
    }
    const cleanConfigText = fs.readFileSync(cleanConfigPath, "utf8");
    expect(cleanConfigText).toContain('model = "gpt-5.4"');
    expect(cleanConfigText).toContain("[model_providers.local]");
    expect(cleanConfigText).not.toContain("[mcp_servers.ambient]");
    expect(cleanConfigText).not.toContain('[plugins."warp@codex-warp"]');
    expect(cleanConfigText).not.toContain("host global instructions");
    expect(fs.readFileSync(path.join(sourceHome, "config.toml"), "utf8")).toBe(rawSourceConfig);

    for (const excluded of [
      "instructions.md",
      "AGENTS.md",
      "hooks.json",
      "skills",
      "agents",
      "rules",
      "plugins",
      "vendor_imports",
      "sessions",
      "history.jsonl",
      "state_5.sqlite",
      ".codex-global-state.json",
    ]) {
      expect(fs.existsSync(path.join(cleanDir, excluded))).toBe(false);
    }

    // OAuth refresh symmetry + Kiln-owned sessions persistence in codex-clean
    fs.rmSync(path.join(cleanDir, "auth.json"), { force: true });
    fs.writeFileSync(path.join(cleanDir, "auth.json"), '{"token":"oauth-refreshed"}', {
      mode: 0o600,
    });
    const nowSec = Date.now() / 1000;
    fs.utimesSync(path.join(sourceHome, "auth.json"), nowSec - 60, nowSec - 60);
    fs.utimesSync(path.join(cleanDir, "auth.json"), nowSec + 10, nowSec + 10);
    fs.mkdirSync(path.join(cleanDir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(cleanDir, "sessions", "kiln-thread.jsonl"), "{}\n", "utf8");

    prepareIsolatedCodexHome(kilnHome, {
      sourceCodexHome: sourceHome,
      isolationMode: "headless_clean",
    });
    expect(fs.readFileSync(path.join(cleanDir, "auth.json"), "utf8")).toBe(
      '{"token":"oauth-refreshed"}',
    );
    expect(fs.existsSync(path.join(cleanDir, "sessions", "kiln-thread.jsonl"))).toBe(true);

    // Removing host config.toml prunes stale config.toml in codex-clean
    fs.rmSync(path.join(sourceHome, "config.toml"));
    prepareIsolatedCodexHome(kilnHome, {
      sourceCodexHome: sourceHome,
      isolationMode: "headless_clean",
    });
    expect(fs.existsSync(cleanConfigPath)).toBe(false);

    // inherit_host parity
    const inheritDir = prepareIsolatedCodexHome(kilnHome, {
      sourceCodexHome: sourceHome,
      isolationMode: "inherit_host",
    });
    expect(inheritDir).toBe(resolveIsolatedCodexHome(kilnHome));
    expect(fs.existsSync(path.join(inheritDir, "instructions.md"))).toBe(true);
    expect(fs.existsSync(path.join(inheritDir, "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(inheritDir, "hooks.json"))).toBe(true);
    expect(fs.existsSync(path.join(inheritDir, "skills", "marker.txt"))).toBe(true);
    expect(fs.existsSync(path.join(inheritDir, "sessions"))).toBe(false);
  });
});
