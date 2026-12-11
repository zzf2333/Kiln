#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const CODE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const CODE_EXT_SET = new Set(CODE_EXTS);
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "public",
  "runtime",
  "coverage",
  ".git",
  "release",
]);

const SOURCE_ROOTS = [
  "packages/protocol/src",
  "packages/kernel/src",
  "packages/mcp/src",
  "packages/cli/src",
  "apps/web/src",
  "apps/desktop/src",
];

const ENTRY_FILES = [
  "packages/protocol/src/index.ts",
  "packages/protocol/src/web.ts",
  "packages/kernel/src/index.ts",
  "packages/mcp/src/index.ts",
  "packages/mcp/src/bin.ts",
  "packages/cli/src/index.ts",
  "packages/cli/src/bin.ts",
  "apps/web/src/main.tsx",
  "apps/desktop/src/main.ts",
  "apps/desktop/src/preload.ts",
];

const APP_EXPORT_SCAN_ROOTS = ["apps/web/src", "apps/desktop/src"];
const FULL_CORPUS_ROOTS = ["packages", "apps", "scripts"];
const DOC_FILES = ["AGENTS.md", "REVIEW.md"];
const BUILTIN_PNPM = new Set(["install", "exec", "audit", "test", "build", "run"]);

export const LEGACY_TEST_ONLY_ALLOWLIST = [
  "apps/web/src/components/detail/DetailActiveRunStage.tsx",
  "apps/web/src/components/detail/DetailRunArtifactsSection.tsx",
];

export const LEGACY_APP_EXPORT_ALLOWLIST = [
  "apps/web/src/api/client.ts:resolvePlaceholdersForCommit",
  "apps/web/src/api/express-client.ts:queueIntakeClarificationPrompt",
  "apps/web/src/api/express-client.ts:consumeIntakeClarificationPrompt",
  "apps/web/src/components/Icons.tsx:ConsoleIcon",
  "apps/web/src/components/Icons.tsx:FeedIcon",
  "apps/web/src/components/MarkdownContent.tsx:parseSafeFileUrl",
  "apps/web/src/components/detail/detailHelpers.ts:parseStageFromDir",
  "apps/web/src/components/detail/kineticFlowModel.ts:findLatestRunIndexForStage",
  "apps/web/src/components/workflowMeta.ts:cloneAtomicNode",
  "apps/web/src/state/format.ts:parseMarkdownBlocks",
  "apps/web/src/state/intake-attachments.ts:collectSentAttachmentIds",
  "apps/web/src/state/pricing.ts:extractAgentQuotas",
  // Legacy allowlist entries removed when dead exports are cleaned up
  "apps/web/src/state/store.ts:createDefaultIntakeForm",
  "apps/web/src/state/store.ts:createEmptyIntakeForm",
  "apps/web/src/state/theme.ts:getSystemTheme",
  "apps/desktop/src/daemon-client.ts:resolveKilnInvocation",
  "apps/desktop/src/model.ts:routeHashFragment",
  "apps/desktop/src/model.ts:platformKilnBinaryName",
];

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

function isTestRelPath(rel) {
  const base = path.posix.basename(rel);
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(base) || rel.includes("/__tests__/");
}

function walkCodeFiles(rootDir, relDirs) {
  const results = [];
  for (const relDir of relDirs) {
    const start = path.join(rootDir, relDir);
    if (!fs.existsSync(start)) continue;
    const stack = [start];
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
        if (entry.name.endsWith(".d.ts")) continue;
        if (!CODE_EXT_SET.has(path.extname(entry.name))) continue;
        results.push(path.relative(rootDir, full).replaceAll("\\", "/"));
      }
    }
  }
  return results.sort();
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function extractModuleSpecifiers(code) {
  const specs = [];
  const re =
    /(?:import|export)\s+(?:type\s+)?(?:[^"'`;]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of code.matchAll(re)) {
    specs.push(m[1] || m[2]);
  }
  return specs;
}

function resolveLocalSpecifier(fromRel, spec, srcSet) {
  if (!spec.startsWith(".")) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  const stripped = base.replace(/\.(js|mjs|cjs|jsx|ts|tsx|mts|cts)$/, "");
  const candidates = [
    base,
    ...CODE_EXTS.map((ext) => stripped + ext),
    ...CODE_EXTS.map((ext) => base + ext),
    ...CODE_EXTS.map((ext) => path.posix.join(stripped, `index${ext}`)),
  ];
  for (const candidate of candidates) {
    if (srcSet.has(candidate)) return candidate;
  }
  return null;
}

function checkOrphanSourceFiles(rootDir, legacyOrphanAllowlist, violations) {
  const allCode = walkCodeFiles(rootDir, SOURCE_ROOTS);
  const srcFiles = allCode.filter((rel) => !isTestRelPath(rel));
  const srcSet = new Set(srcFiles);
  const corpusCache = new Map();
  const readStripped = (rel) => {
    if (!corpusCache.has(rel)) {
      corpusCache.set(rel, stripComments(fs.readFileSync(path.join(rootDir, rel), "utf8")));
    }
    return corpusCache.get(rel);
  };

  const reachable = new Set();
  const queue = [];
  for (const entry of ENTRY_FILES) {
    if (srcSet.has(entry)) {
      reachable.add(entry);
      queue.push(entry);
    }
  }
  while (queue.length > 0) {
    const current = queue.shift();
    for (const spec of extractModuleSpecifiers(readStripped(current))) {
      const target = resolveLocalSpecifier(current, spec, srcSet);
      if (target && !reachable.has(target)) {
        reachable.add(target);
        queue.push(target);
      }
    }
  }

  const allowSet = new Set(legacyOrphanAllowlist);
  for (const rel of srcFiles) {
    if (reachable.has(rel) || allowSet.has(rel)) continue;
    violations.push(
      `[orphan-source-file] ${rel}: unreachable from any package/app entry point -> Wire it into an entry point, or delete the dead file and obsolete tests so agents cannot copy stale patterns.`,
    );
  }

  for (const allowed of legacyOrphanAllowlist) {
    if (!srcSet.has(allowed) || reachable.has(allowed)) {
      violations.push(
        `[stale-allowlist] ${allowed}: remove obsolete entry from LEGACY_TEST_ONLY_ALLOWLIST in scripts/check-dead-code.mjs`,
      );
    }
  }
}

function checkDeadAppExports(rootDir, legacyExportAllowlist, violations) {
  const fullFiles = walkCodeFiles(rootDir, FULL_CORPUS_ROOTS).filter(
    (rel) => rel !== "scripts/check-dead-code.mjs",
  );
  const fullCorpus = new Map();
  for (const rel of fullFiles) {
    fullCorpus.set(rel, fs.readFileSync(path.join(rootDir, rel), "utf8"));
  }

  const entrySet = new Set(ENTRY_FILES);
  const appFiles = walkCodeFiles(rootDir, APP_EXPORT_SCAN_ROOTS).filter(
    (rel) => !isTestRelPath(rel) && !entrySet.has(rel),
  );
  const declRe = /^\s*export\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
  const allowSet = new Set(legacyExportAllowlist);
  const deadFound = new Set();

  for (const rel of appFiles) {
    const code = stripComments(
      fullCorpus.get(rel) ?? fs.readFileSync(path.join(rootDir, rel), "utf8"),
    );
    for (const m of code.matchAll(declRe)) {
      const sym = m[1];
      const symRe = new RegExp(`\\b${sym}\\b`);
      let usedElsewhere = false;
      for (const [otherRel, otherText] of fullCorpus) {
        if (otherRel === rel) continue;
        if (symRe.test(otherText)) {
          usedElsewhere = true;
          break;
        }
      }
      if (usedElsewhere) continue;
      const key = `${rel}:${sym}`;
      deadFound.add(key);
      if (!allowSet.has(key)) {
        violations.push(
          `[dead-app-export] ${key}: exported function/class is unused across the repo -> Remove the "export" keyword (so oxlint catches unused internals) or delete the dead symbol.`,
        );
      }
    }
  }

  for (const allowed of legacyExportAllowlist) {
    if (!deadFound.has(allowed)) {
      violations.push(
        `[stale-allowlist] ${allowed}: remove obsolete entry from LEGACY_APP_EXPORT_ALLOWLIST in scripts/check-dead-code.mjs`,
      );
    }
  }
}

function checkDocDeadRefs(rootDir, violations) {
  const pkgPath = path.join(rootDir, "package.json");
  if (!fs.existsSync(pkgPath)) return;
  const rootPkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const validScripts = new Set(Object.keys(rootPkg.scripts ?? {}));
  const pathTokenRe =
    /`((?:apps|packages|scripts|packaging|docs|evals|\.github)\/[A-Za-z0-9._/{}*-]+)`/g;
  const pnpmRunRe = /`pnpm\s+(?:run\s+)?([a-z][a-z0-9:_-]+)(?:\s|`)/g;

  for (const docRel of DOC_FILES) {
    const docAbs = path.join(rootDir, docRel);
    if (!fs.existsSync(docAbs)) continue;
    const body = fs.readFileSync(docAbs, "utf8");

    for (const m of body.matchAll(pathTokenRe)) {
      const raw = m[1].split("#")[0].replace(/\/+$/, "");
      const target =
        raw.includes("*") || raw.includes("{")
          ? raw.split(/[*{}]/)[0].replace(/\/[^/]*$/, "") || "."
          : raw;
      if (!fs.existsSync(path.join(rootDir, target))) {
        violations.push(
          `[doc-dead-ref] ${docRel}: dead repo path \`${raw}\` -> Update ${docRel} or restore the target.`,
        );
      }
    }

    for (const m of body.matchAll(pnpmRunRe)) {
      const script = m[1];
      if (BUILTIN_PNPM.has(script) || validScripts.has(script)) continue;
      violations.push(
        `[doc-dead-ref] ${docRel}: unknown pnpm script \`pnpm ${script}\` -> Update ${docRel} or add "${script}" to package.json.`,
      );
    }
  }
}

export function runDeadCodeCheck(rootDir, options = {}) {
  const legacyOrphanAllowlist = options.legacyOrphanAllowlist ?? LEGACY_TEST_ONLY_ALLOWLIST;
  const legacyExportAllowlist = options.legacyExportAllowlist ?? LEGACY_APP_EXPORT_ALLOWLIST;
  const violations = [];
  checkOrphanSourceFiles(rootDir, legacyOrphanAllowlist, violations);
  checkDeadAppExports(rootDir, legacyExportAllowlist, violations);
  checkDocDeadRefs(rootDir, violations);
  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const rootDir = parseRootArg(process.argv.slice(2));
  const violations = runDeadCodeCheck(rootDir);
  if (violations.length > 0) {
    process.stderr.write(
      `Dead-code check failed (${violations.length} violation(s)):\n- ${violations.join("\n- ")}\n`,
    );
    process.exit(1);
  }
  process.stdout.write("Dead-code check passed.\n");
}
