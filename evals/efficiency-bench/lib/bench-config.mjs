import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const INK_HUD_SOURCE = "/Users/saonian/Code/OpenSource/ink-hud";
export const INK_HUD_BASELINE_SHA = "a6950f94e2a37627079666916f017dc62fcc0548";

export async function importWorkspaceDeps(worktreeRoot) {
  const protocolMod = await import(
    pathToFileURL(path.join(worktreeRoot, "packages/protocol/dist/index.js")).href
  );
  const yamlMod = await import(
    pathToFileURL(path.join(worktreeRoot, "packages/kernel/node_modules/yaml/dist/index.js")).href
  );
  return { protocol: protocolMod, yaml: yamlMod.default ?? yamlMod };
}

export function cloneBaselineRepo(destRepoDir) {
  fs.rmSync(destRepoDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destRepoDir), { recursive: true });
  execFileSync("git", ["clone", "--quiet", INK_HUD_SOURCE, destRepoDir], {
    stdio: "pipe",
    encoding: "utf8",
  });
  execFileSync("git", ["-C", destRepoDir, "checkout", "-B", "main", INK_HUD_BASELINE_SHA], {
    stdio: "pipe",
    encoding: "utf8",
  });
  execFileSync("git", ["-C", destRepoDir, "remote", "remove", "origin"], {
    stdio: "pipe",
    encoding: "utf8",
  });

  const srcModules = path.join(INK_HUD_SOURCE, "node_modules");
  const dstModules = path.join(destRepoDir, "node_modules");
  if (fs.existsSync(srcModules)) {
    if (process.platform === "darwin") {
      execFileSync("/bin/cp", ["-cR", srcModules, dstModules], { stdio: "pipe" });
    } else {
      fs.cpSync(srcModules, dstModules, { recursive: true });
    }
  }

  const testOut = execFileSync("pnpm", ["test"], {
    cwd: destRepoDir,
    encoding: "utf8",
    stdio: "pipe",
  });
  if (!testOut.includes("53 passed") || !testOut.includes("692 passed")) {
    console.warn(
      `[WARN] Unexpected baseline test summary in ${destRepoDir}:\n${testOut.slice(-400)}`,
    );
  } else {
    console.log(`[OK] Baseline ink-hud a6950f9 tests passed (53 files, 692 tests)`);
  }
  execFileSync("pnpm", ["build"], { cwd: destRepoDir, stdio: "pipe", encoding: "utf8" });
}

export function writeKilnShim(binDir, cliBinPath) {
  fs.mkdirSync(binDir, { recursive: true });
  const shimPath = path.join(binDir, "kiln");
  const script = `#!/usr/bin/env bash
set -euo pipefail
KILN_CLI=${JSON.stringify(cliBinPath)}
if [ "$#" -gt 0 ] && [ "$1" = "probe-check" ]; then
  HAS_PORT=0
  for arg in "$@"; do
    case "$arg" in
      --port|-p|--port=*) HAS_PORT=1 ;;
    esac
  done
  shift
  if [ "$HAS_PORT" -eq 0 ] && [ -n "\${KILN_PORT:-}" ]; then
    exec ${JSON.stringify(process.execPath)} "$KILN_CLI" --kiln-home "$KILN_HOME" probe-check --port "$KILN_PORT" "$@"
  else
    exec ${JSON.stringify(process.execPath)} "$KILN_CLI" --kiln-home "$KILN_HOME" probe-check "$@"
  fi
fi
exec ${JSON.stringify(process.execPath)} "$KILN_CLI" --kiln-home "$KILN_HOME" "$@"
`;
  fs.writeFileSync(shimPath, script, { mode: 0o755 });
  fs.chmodSync(shimPath, 0o755);
  return shimPath;
}

export function writePinnedConfigs(kilnHome, repoDir, deps) {
  const { protocol, yaml } = deps;
  const configDir = path.join(kilnHome, "config");
  const spaceDir = path.join(kilnHome, "spaces", "ink-hud");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(spaceDir, { recursive: true });

  const providers = protocol.ProvidersConfigSchema.parse({
    schema_version: 1,
    providers: [
      {
        id: "pi",
        label: "Pi Coding Agent",
        adapter: "pi_rpc",
        enabled: true,
        command: "pi",
        args: ["--mode", "rpc"],
        env: {},
        custom_models: [],
        usage_rule: {
          scope: "per_message",
          input_includes_cache: false,
          reasoning_included_in_output: true,
        },
      },
      {
        id: "agy",
        label: "Antigravity CLI",
        adapter: "acp",
        enabled: true,
        command: "agy",
        args: ["acp", "--stdio", "--disable-telemetry"],
        env: {},
        custom_models: [],
        usage_rule: {
          scope: "per_turn",
          input_includes_cache: false,
          reasoning_included_in_output: true,
        },
      },
      {
        id: "codex",
        label: "Codex CLI",
        adapter: "codex_app_server",
        enabled: false,
        command: "codex",
        args: ["app-server"],
      },
      {
        id: "claude",
        label: "Claude Code",
        adapter: "claude_direct",
        enabled: false,
        command: "claude",
        args: ["-p", "--output-format", "stream-json", "--input-format", "stream-json"],
      },
      {
        id: "gemini",
        label: "Gemini CLI",
        adapter: "acp",
        enabled: false,
        command: "gemini",
        args: ["--experimental-acp"],
      },
      {
        id: "opencode",
        label: "OpenCode",
        adapter: "acp",
        enabled: false,
        command: "opencode",
        args: ["acp"],
      },
    ],
  });

  const fullDeliveryTemplate = {
    id: "full_delivery",
    name: "全链路交付（方案设计 + 闭环审查验收）",
    description: "方案设计 → [实施 ↔ 门禁 ↔ 真实验收 || 独立审查] → 合并交付",
    builtin: true,
    blueprint: protocol.buildWorkflowPreset("full_delivery", { humanAccept: false }),
  };

  const workflows = protocol.WorkflowsConfigSchema.parse({
    schema_version: 1,
    default_template_id: "standard_dev",
    heterogeneous_review: false,
    stage_bindings: {
      implement: { provider: "pi", model: "group/work", effort: "high" },
      advisor: { provider: "agy", model: "gemini-4-carbon-high", effort: "high" },
      review: { provider: "agy", model: "claude-opus-5-5-medium", effort: "medium" },
      accept: { provider: "agy", model: "gemini-pro-orchestrator-neon", effort: "high" },
    },
    stage_fallbacks: {},
    allow_full_access_fallback: {},
    verifier_capabilities: ["cli"],
    deliver_mode: "kernel",
    default_autonomy: "cruise",
    templates: [...protocol.createDefaultWorkflowTemplates(), fullDeliveryTemplate],
  });

  const roster = protocol.projectWorkflowsConfigToRoster(workflows, null);
  roster.roster.fast_fix.enabled = false;
  roster.roster.fast_fix.escalation_target = "main_dev";
  roster.roster.main_dev.allow_full_access_fallback = false;
  protocol.RosterConfigSchema.parse(roster);

  const limits = protocol.LimitsConfigSchema.parse({
    schema_version: 1,
    max_concurrent_slots: 4,
    p0_extra_slot: true,
    max_waiting_wip: 5,
    retries_per_stage: 2,
    review_rounds: 2,
    advisor_calls: 3,
    max_card_tokens: 5_000_000,
    stall_timeout_sec: 600,
    tool_stall_timeout_sec: 180,
  });

  const space = protocol.SpaceConfigSchema.parse({
    schema_version: 1,
    id: "ink-hud",
    name: "ink-hud",
    repo_path: repoDir,
    default_branch: "main",
    copy_untracked: [],
    clone_deps: ["node_modules"],
    default_accept_cmd: "pnpm lint && pnpm typecheck && pnpm test && pnpm build",
    accept_entry: {
      kind: "cli_binary",
      prepare_cmd: "pnpm build",
      entry_hint: "dist/index.js",
      required_capability: "cli",
    },
    freeze_patterns: [],
    scripts: {
      test: "pnpm test",
      lint: "pnpm lint",
    },
  });

  fs.writeFileSync(path.join(configDir, "providers.yaml"), yaml.stringify(providers));
  fs.writeFileSync(path.join(configDir, "workflows.yaml"), yaml.stringify(workflows));
  fs.writeFileSync(path.join(configDir, "roster.yaml"), yaml.stringify(roster));
  fs.writeFileSync(path.join(configDir, "limits.yaml"), yaml.stringify(limits));
  fs.writeFileSync(path.join(spaceDir, "space.yaml"), yaml.stringify(space));
}

export function preseedS2AcceptProbe(benchDir, kilnHome, yaml) {
  const probeSrc = path.join(benchDir, "probes", "s2-repro-pitfall.mjs");
  const probeBytes = fs.readFileSync(probeSrc);
  const sha256 = crypto.createHash("sha256").update(probeBytes).digest("hex");
  const probesDir = path.join(kilnHome, "tasks", "s2-rework", "accept_probes");
  fs.mkdirSync(probesDir, { recursive: true });
  const dstProbe = path.join(probesDir, "s2-repro-pitfall.mjs");
  if (fs.existsSync(dstProbe)) {
    fs.chmodSync(dstProbe, 0o644);
  }
  fs.writeFileSync(dstProbe, probeBytes);
  fs.chmodSync(dstProbe, 0o444);

  const manifest = {
    schema_version: 1,
    contract_version: 1,
    entries: [
      {
        id: "probe-s2-repro",
        filename: "s2-repro-pitfall.mjs",
        sha256,
        runner: "node",
        source_run_id: "bench-preseed",
        created_at: new Date().toISOString(),
      },
    ],
  };
  fs.writeFileSync(path.join(probesDir, "manifest.yaml"), yaml.stringify(manifest));
}
