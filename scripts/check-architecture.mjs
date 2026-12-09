#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const SDK_PACKAGES = [
  "@agentclientprotocol/sdk",
  "@mariozechner/pi-coding-agent",
  "@openai/codex-sdk",
  "@anthropic-ai/sdk",
  "@anthropic-ai/claude-agent-sdk",
  "@anthropic-ai/claude-code",
];

const NODE_BUILTINS = new Set([
  "assert",
  "buffer",
  "child_process",
  "crypto",
  "events",
  "fs",
  "http",
  "https",
  "net",
  "os",
  "path",
  "process",
  "readline",
  "sqlite",
  "stream",
  "url",
  "util",
  "worker_threads",
]);

const CODE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "public",
  "runtime",
  ".git",
  "coverage",
  "__tests__",
]);

function parseRootArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      return path.resolve(argv[i + 1]);
    }
    if (argv[i].startsWith("--root=")) {
      return path.resolve(argv[i].slice("--root=".length));
    }
  }
  return process.cwd();
}

function walkSourceFiles(rootDir, relDir) {
  const base = path.join(rootDir, relDir);
  if (!fs.existsSync(base)) return [];
  const results = [];
  const stack = [base];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      if (CODE_EXTS.has(path.extname(entry.name))) {
        results.push({ full, rel: path.relative(rootDir, full).replaceAll("\\", "/") });
      }
    }
  }
  return results;
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function extractModuleSpecifiers(code) {
  const specs = [];
  const re =
    /(?:import|export)\s+(?:type\s+)?(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of code.matchAll(re)) {
    specs.push({ raw: m[0], spec: m[1] || m[2] });
  }
  return specs;
}

function isNodeBuiltin(spec) {
  return spec.startsWith("node:") || NODE_BUILTINS.has(spec.split("/")[0]);
}

function checkVersionMatch(violations, rootDir, relPath, pattern, expected, label) {
  const full = path.join(rootDir, relPath);
  if (!fs.existsSync(full)) return false;
  const text = fs.readFileSync(full, "utf8");
  const matches = [...text.matchAll(pattern)];
  if (matches.length === 0) {
    violations.push(`[version-parity] ${relPath}: missing ${label} pattern`);
    return true;
  }
  for (const m of matches) {
    if (m[1] !== expected) {
      violations.push(`[version-parity] ${relPath}: ${label}="${m[1]}" !== "${expected}"`);
    }
  }
  return true;
}

export function runArchitectureCheck(rootDir) {
  const violations = [];

  // 1. protocol-pure
  for (const file of walkSourceFiles(rootDir, "packages/protocol/src")) {
    const code = stripComments(fs.readFileSync(file.full, "utf8"));
    for (const { spec } of extractModuleSpecifiers(code)) {
      if (
        isNodeBuiltin(spec) ||
        spec === "bun:sqlite" ||
        spec.startsWith("@kiln/") ||
        SDK_PACKAGES.some((s) => spec.startsWith(s))
      ) {
        violations.push(
          `[protocol-pure] ${file.rel}: forbidden import "${spec}" -> Keep packages/protocol runtime-pure with zero Node built-ins, @kiln/*, or agent SDK imports.`,
        );
      }
    }
  }

  // 2. protocol-web-zero-zod
  const webEntry = path.join(rootDir, "packages/protocol/src/web.ts");
  if (fs.existsSync(webEntry)) {
    const code = stripComments(fs.readFileSync(webEntry, "utf8"));
    const allowedRuntimeMods = new Set([
      "./constants.js",
      "./constants",
      "./pricing.js",
      "./pricing",
      "./workflow-core.js",
      "./workflow-core",
    ]);
    for (const { raw, spec } of extractModuleSpecifiers(code)) {
      if (spec === "zod" || spec.startsWith("zod/")) {
        violations.push(
          `[protocol-web-zero-zod] packages/protocol/src/web.ts: forbidden zod import "${spec}" -> Export pure constants/types from @kiln/protocol/web instead of Zod schemas.`,
        );
        continue;
      }
      if (/^\s*(?:import|export)\s+type\b/.test(raw)) continue;
      if (
        (spec === "./api.js" || spec === "./api") &&
        /\{\s*extractLocalPreviewUrls\s*\}/.test(raw)
      ) {
        continue;
      }
      if (!allowedRuntimeMods.has(spec)) {
        violations.push(
          `[protocol-web-zero-zod] packages/protocol/src/web.ts: non-type runtime import/export "${raw.trim()}" must target zero-Zod modules -> Use "import type"/"export type" or move pure helpers into constants/pricing/workflow-core.`,
        );
      }
    }
  }

  // 3. web-dependency-boundary
  for (const file of walkSourceFiles(rootDir, "apps/web/src")) {
    const code = stripComments(fs.readFileSync(file.full, "utf8"));
    for (const { spec } of extractModuleSpecifiers(code)) {
      if (
        isNodeBuiltin(spec) ||
        spec === "bun:sqlite" ||
        spec === "@kiln/kernel" ||
        spec.startsWith("@kiln/kernel/") ||
        spec === "@kiln/mcp" ||
        spec === "@kiln/cli" ||
        spec === "@kiln/desktop" ||
        SDK_PACKAGES.some((s) => spec.startsWith(s))
      ) {
        violations.push(
          `[web-dependency-boundary] ${file.rel}: forbidden import "${spec}" -> apps/web must only talk to @kiln/protocol/web and HTTP/SSE APIs.`,
        );
      }
    }
  }

  // 4. mcp-no-direct-persistence
  for (const file of walkSourceFiles(rootDir, "packages/mcp/src")) {
    const code = stripComments(fs.readFileSync(file.full, "utf8"));
    for (const { spec } of extractModuleSpecifiers(code)) {
      if (
        spec === "node:sqlite" ||
        spec === "bun:sqlite" ||
        spec === "@kiln/kernel" ||
        spec.startsWith("@kiln/kernel/")
      ) {
        violations.push(
          `[mcp-no-direct-persistence] ${file.rel}: forbidden persistence/kernel import "${spec}" -> Route writes through kilnd RPC instead of importing kernel/sqlite in packages/mcp.`,
        );
      }
    }
    if (
      /\b(writeFileSync|writeFile|renameSync|appendFileSync|mkdirSync|DatabaseSync)\b/.test(code)
    ) {
      violations.push(
        `[mcp-no-direct-persistence] ${file.rel}: direct filesystem/sqlite write call forbidden -> Delegate state mutations to kilnd RPC instead of writing files/SQLite from packages/mcp.`,
      );
    }
  }

  // 5. sdk-isolation
  for (const pkgDir of ["packages", "apps"]) {
    for (const file of walkSourceFiles(rootDir, pkgDir)) {
      if (file.rel.startsWith("packages/kernel/src/backend/")) continue;
      const code = stripComments(fs.readFileSync(file.full, "utf8"));
      for (const { spec } of extractModuleSpecifiers(code)) {
        if (SDK_PACKAGES.some((sdk) => spec === sdk || spec.startsWith(`${sdk}/`))) {
          violations.push(
            `[sdk-isolation] ${file.rel}: backend SDK "${spec}" imported outside packages/kernel/src/backend/ -> Wrap provider SDK calls behind packages/kernel/src/backend/.`,
          );
        }
      }
    }
  }

  // 6. atomic-persistence
  const writeAllowed = new Set([
    "packages/kernel/src/store/fs-atomic.ts",
    "packages/kernel/src/server/tui-launcher.ts",
  ]);
  for (const dir of [
    "packages/kernel/src/store",
    "packages/kernel/src/state",
    "packages/kernel/src/server",
    "packages/mcp/src",
  ]) {
    for (const file of walkSourceFiles(rootDir, dir)) {
      if (writeAllowed.has(file.rel)) continue;
      const code = stripComments(fs.readFileSync(file.full, "utf8"));
      if (/\.(writeFileSync|writeFile|truncateSync|appendFileSync)\s*\(/.test(code)) {
        violations.push(
          `[atomic-persistence] ${file.rel}: direct writeFileSync/writeFile/truncateSync/appendFileSync bypasses fs-atomic -> Use helpers in packages/kernel/src/store/fs-atomic.ts.`,
        );
      }
    }
  }

  // 6b. server-no-direct-sqlite (HTTP/server layer delegates transactions to store/state)
  for (const file of walkSourceFiles(rootDir, "packages/kernel/src/server")) {
    const code = stripComments(fs.readFileSync(file.full, "utf8"));
    if (/\bsqlite\.(transaction|db)\b|\bsqlite\s*\.\s*prepare\s*\(/.test(code)) {
      violations.push(
        `[server-no-direct-sqlite] ${file.rel}: direct sqlite transaction/query belongs in packages/kernel/src/store/ or state/ -> Move SQLite queries into store/ or state/ modules.`,
      );
    }
  }

  // 6c. agent-no-auto-ignition (MCP and interactive chat paths may never enqueue or create tasks directly)
  for (const rel of [
    "packages/kernel/src/server/mcp-rpc.ts",
    "packages/kernel/src/server/chat.ts",
  ]) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) continue;
    const code = stripComments(fs.readFileSync(full, "utf8"));
    if (
      /\b(onTaskQueued|commitTaskCardsBatch|commitSplitCards|supersedePendingDecisionForRework)\b|\.createTask\s*\(/.test(
        code,
      )
    ) {
      violations.push(
        `[agent-no-auto-ignition] ${rel}: agent proposal path cannot reference scheduler ignition or card creation APIs`,
      );
    }
  }

  // 7. version-parity
  const protoPkgPath = path.join(rootDir, "packages/protocol/package.json");
  if (fs.existsSync(protoPkgPath)) {
    const canonical = JSON.parse(fs.readFileSync(protoPkgPath, "utf8")).version;
    for (const pkgRel of [
      "packages/kernel/package.json",
      "packages/mcp/package.json",
      "packages/cli/package.json",
      "apps/web/package.json",
      "apps/desktop/package.json",
    ]) {
      const p = path.join(rootDir, pkgRel);
      if (fs.existsSync(p)) {
        const v = JSON.parse(fs.readFileSync(p, "utf8")).version;
        if (v !== canonical) {
          violations.push(`[version-parity] ${pkgRel}: version="${v}" !== "${canonical}"`);
        }
      }
    }
    checkVersionMatch(
      violations,
      rootDir,
      "packages/kernel/src/index.ts",
      /KERNEL_VERSION\s*=\s*"([^"]+)"/g,
      canonical,
      "KERNEL_VERSION",
    );
    checkVersionMatch(
      violations,
      rootDir,
      "packages/kernel/src/server/daemon.ts",
      /DEFAULT_SERVER_VERSION\s*=\s*"([^"]+)"/g,
      canonical,
      "DEFAULT_SERVER_VERSION",
    );
    checkVersionMatch(
      violations,
      rootDir,
      "packages/kernel/src/server/http-api.ts",
      /deps\.version\s*\?\?\s*"([^"]+)"/g,
      canonical,
      "http-api version fallback",
    );
    checkVersionMatch(
      violations,
      rootDir,
      "packages/mcp/src/server.ts",
      /options\.version\s*\?\?\s*"([^"]+)"/g,
      canonical,
      "mcp version fallback",
    );
    checkVersionMatch(
      violations,
      rootDir,
      "packages/cli/src/commands.ts",
      /CLI_VERSION\s*=\s*"([^"]+)"/g,
      canonical,
      "CLI_VERSION",
    );
    checkVersionMatch(
      violations,
      rootDir,
      "apps/desktop/src/daemon-client.ts",
      /resolveDesktopVersion\(fallback\s*=\s*"([^"]+)"\)/g,
      canonical,
      "resolveDesktopVersion fallback",
    );
    checkVersionMatch(
      violations,
      rootDir,
      "packages/kernel/src/backend/codex-app-server.ts",
      /clientInfo:\s*\{[^}]*version:\s*"([^"]+)"/g,
      canonical,
      "codex clientInfo.version",
    );
    const foundNestedAcp = checkVersionMatch(
      violations,
      rootDir,
      "packages/kernel/src/backend/acp/acp-backend.ts",
      /clientInfo:\s*\{[^}]*version:\s*"([^"]+)"/g,
      canonical,
      "acp clientInfo.version",
    );
    if (!foundNestedAcp) {
      checkVersionMatch(
        violations,
        rootDir,
        "packages/kernel/src/backend/acp-backend.ts",
        /clientInfo:\s*\{[^}]*version:\s*"([^"]+)"/g,
        canonical,
        "acp clientInfo.version",
      );
    }
    checkVersionMatch(
      violations,
      rootDir,
      "packaging/homebrew/Formula/kiln.rb",
      /^\s*version\s+"([^"]+)"/gm,
      canonical,
      "Formula version",
    );
    checkVersionMatch(
      violations,
      rootDir,
      "packaging/homebrew/Casks/kiln-app.rb",
      /^\s*version\s+"([^"]+)"/gm,
      canonical,
      "Cask version",
    );
  }

  return violations;
}

if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith("check-architecture.mjs")
) {
  const rootDir = parseRootArg(process.argv.slice(2));
  const violations = runArchitectureCheck(rootDir);
  if (violations.length > 0) {
    process.stderr.write(
      `Architecture check failed (${violations.length} violation(s)):\n- ${violations.join("\n- ")}\n`,
    );
    process.exit(1);
  }
  process.stdout.write("Architecture check passed.\n");
}
