import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BackendIsolationMode } from "@kiln/protocol";
import { writeFileAtomic } from "../store/index.js";

const CODEX_SHARED_FILES = [
  "auth.json",
  "config.toml",
  "instructions.md",
  "AGENTS.md",
  "hooks.json",
] as const;

const CODEX_SHARED_DIRS = ["skills", "agents", "rules", "plugins", "vendor_imports"] as const;

const CODEX_CLEAN_PRUNED_ENTRIES = [
  "instructions.md",
  "AGENTS.md",
  "hooks.json",
  "skills",
  "agents",
  "rules",
  "plugins",
  "vendor_imports",
] as const;

const CODEX_HOST_STATE_ENTRIES = [
  "sessions",
  "history.jsonl",
  "session_index.jsonl",
  ".codex-global-state.json",
] as const;

const STRIPPED_TOML_ROOT_SECTIONS = new Set(["mcp_servers", "plugins", "hooks", "skills"]);
const STRIPPED_TOML_TOP_LEVEL_KEYS = new Set([
  "instructions",
  "model_instructions_file",
  "developer_instructions",
  "mcp_servers",
  "plugins",
  "hooks",
  "skills",
]);

/**
 * Resolves Kiln's isolated `CODEX_HOME` directory under `<kilnHome>/agent-homes/codex`
 * for `inherit_host` sessions so Kiln never pollutes the user's personal `~/.codex` session list.
 */
export function resolveIsolatedCodexHome(kilnHome: string): string {
  return path.join(path.resolve(kilnHome), "agent-homes", "codex");
}

/**
 * Resolves Kiln's clean headless `CODEX_HOME` directory under `<kilnHome>/agent-homes/codex-clean`,
 * containing only `auth.json` and a sanitized `config.toml` stripped of host extensions/MCPs/instructions.
 */
export function resolveHeadlessCleanCodexHome(kilnHome: string): string {
  return path.join(path.resolve(kilnHome), "agent-homes", "codex-clean");
}

function isPathWithinDir(candidatePath: string, parentDir: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedParent = path.resolve(parentDir);
  if (resolvedCandidate === resolvedParent) {
    return true;
  }
  const prefix = resolvedParent.endsWith(path.sep) ? resolvedParent : resolvedParent + path.sep;
  return resolvedCandidate.startsWith(prefix);
}

function removeStaleMirrorSymlink(dstPath: string, targetDir: string, sourceDir: string): void {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(dstPath);
  } catch {
    return;
  }
  if (!lst.isSymbolicLink()) {
    return;
  }
  try {
    const rawLink = fs.readlinkSync(dstPath);
    const resolvedLink = path.resolve(targetDir, rawLink);
    if (isPathWithinDir(resolvedLink, sourceDir)) {
      fs.rmSync(dstPath, { force: true });
    }
  } catch {
    fs.rmSync(dstPath, { force: true });
  }
}

function extractFirstTomlKeySegment(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (s[0] === '"') {
    let i = 1;
    let out = "";
    while (i < s.length) {
      if (s[i] === "\\" && i + 1 < s.length) {
        out += s[i + 1];
        i += 2;
      } else if (s[i] === '"') {
        return out;
      } else {
        out += s[i++];
      }
    }
    return null;
  }
  if (s[0] === "'") {
    const end = s.indexOf("'", 1);
    return end === -1 ? null : s.slice(1, end);
  }
  const match = /^([A-Za-z0-9_-]+)/.exec(s);
  return match?.[1] ?? null;
}

function parseTableHeaderRoot(trimmedLine: string): string | null {
  const isArrayTable = trimmedLine.startsWith("[[");
  if (!isArrayTable && !trimmedLine.startsWith("[")) {
    return null;
  }
  let i = isArrayTable ? 2 : 1;
  let inDq = false;
  let inSq = false;
  while (i < trimmedLine.length) {
    const ch = trimmedLine[i];
    if (inDq) {
      if (ch === "\\" && i + 1 < trimmedLine.length) {
        i += 2;
        continue;
      }
      if (ch === '"') inDq = false;
    } else if (inSq) {
      if (ch === "'") inSq = false;
    } else if (ch === '"') {
      inDq = true;
    } else if (ch === "'") {
      inSq = true;
    } else if (isArrayTable && ch === "]" && trimmedLine[i + 1] === "]") {
      return extractFirstTomlKeySegment(trimmedLine.slice(2, i));
    } else if (!isArrayTable && ch === "]") {
      return extractFirstTomlKeySegment(trimmedLine.slice(1, i));
    }
    i += 1;
  }
  return null;
}

interface TomlValueScanState {
  mlQuote: '"""' | "'''" | null;
  bracketDepth: number;
  braceDepth: number;
}

function consumeClosingMultilineQuotes(line: string, index: number, quoteChar: '"' | "'"): number {
  let run = 0;
  while (index + run < line.length && line[index + run] === quoteChar && run < 5) {
    run += 1;
  }
  return run >= 3 ? run : 0;
}

function advanceTomlValueState(line: string, state: TomlValueScanState): TomlValueScanState {
  let { mlQuote, bracketDepth, braceDepth } = state;
  let i = 0;
  let inDq = false;
  let inSq = false;

  while (i < line.length) {
    const ch = line[i];
    if (mlQuote === '"""') {
      if (ch === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      const consumed = consumeClosingMultilineQuotes(line, i, '"');
      if (consumed > 0) {
        mlQuote = null;
        i += consumed;
        continue;
      }
      i += 1;
      continue;
    }
    if (mlQuote === "'''") {
      const consumed = consumeClosingMultilineQuotes(line, i, "'");
      if (consumed > 0) {
        mlQuote = null;
        i += consumed;
        continue;
      }
      i += 1;
      continue;
    }
    if (inDq) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (ch === '"') inDq = false;
      i += 1;
      continue;
    }
    if (inSq) {
      if (ch === "'") inSq = false;
      i += 1;
      continue;
    }
    if (ch === "#") break;
    if (line.startsWith('"""', i)) {
      mlQuote = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      mlQuote = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      inDq = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSq = true;
      i += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }
    i += 1;
  }

  return { mlQuote, bracketDepth, braceDepth };
}

function findTomlAssignmentIndex(line: string): number {
  let inDq = false;
  let inSq = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDq) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === '"') inDq = false;
    } else if (inSq) {
      if (ch === "'") inSq = false;
    } else if (ch === '"') {
      inDq = true;
    } else if (ch === "'") {
      inSq = true;
    } else if (ch === "#") {
      return -1;
    } else if (ch === "=") {
      return i;
    }
  }
  return -1;
}

/**
 * Strips host ambient extensions (`[mcp_servers.*]`, `[plugins.*]`, `[hooks.*]`, `[[skills.*]]`)
 * and personal top-level prompt overrides (`instructions`, `model_instructions_file`, `developer_instructions`)
 * from a Codex `config.toml` while preserving `model`, `model_provider`, `[model_providers.*]`,
 * `approval_policy`, `sandbox_mode`, and unrelated settings without corrupting multiline TOML values.
 */
export function sanitizeCodexConfigToml(rawToml: string): string {
  const lines = rawToml.split(/\r?\n/);
  const out: string[] = [];
  let currentRootSection = "";
  let skipSection = false;
  let skipMultilineValue = false;
  let valState: TomlValueScanState = { mlQuote: null, bracketDepth: 0, braceDepth: 0 };

  for (const line of lines) {
    const inMultilineValue =
      valState.mlQuote !== null || valState.bracketDepth > 0 || valState.braceDepth > 0;

    if (inMultilineValue) {
      valState = advanceTomlValueState(line, valState);
      if (!skipSection && !skipMultilineValue) {
        out.push(line);
      }
      if (valState.mlQuote === null && valState.bracketDepth === 0 && valState.braceDepth === 0) {
        skipMultilineValue = false;
      }
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      if (!skipSection) {
        out.push(line);
      }
      continue;
    }

    if (trimmed.startsWith("[")) {
      const root = parseTableHeaderRoot(trimmed);
      if (root !== null) {
        currentRootSection = root;
        skipSection = STRIPPED_TOML_ROOT_SECTIONS.has(root);
        if (!skipSection) {
          out.push(line);
        }
        continue;
      }
    }

    const eqIdx = findTomlAssignmentIndex(line);
    if (eqIdx > 0) {
      const lhs = line.slice(0, eqIdx).trim();
      const rhs = line.slice(eqIdx + 1);
      const firstKey = extractFirstTomlKeySegment(lhs);
      const nextState = advanceTomlValueState(rhs, {
        mlQuote: null,
        bracketDepth: 0,
        braceDepth: 0,
      });
      const stillOpen =
        nextState.mlQuote !== null || nextState.bracketDepth > 0 || nextState.braceDepth > 0;

      if (skipSection) {
        valState = nextState;
        continue;
      }
      if (currentRootSection === "" && firstKey && STRIPPED_TOML_TOP_LEVEL_KEYS.has(firstKey)) {
        valState = nextState;
        skipMultilineValue = stillOpen;
        continue;
      }
      valState = nextState;
      out.push(line);
      continue;
    }

    if (!skipSection) {
      out.push(line);
    }
  }

  const normalized = out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return normalized.length > 0 ? `${normalized}\n` : "";
}

function parseTomlStringValue(rawLine: string, key: string): string | null {
  const match = new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(rawLine);
  return (match?.[1] ?? match?.[2] ?? "").trim() || null;
}

/**
 * Extracts a configured OpenAI / Codex base URL from env or `<codexHome>/config.toml`
 * so `probeProvider()` can detect unreachable loopback inference servers.
 */
export function extractCodexLoopbackBaseUrl(
  env: NodeJS.ProcessEnv,
  codexHome?: string,
): string | null {
  const fromEnv = env.OPENAI_BASE_URL?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  if (!codexHome) {
    return null;
  }
  const configPath = path.join(codexHome, "config.toml");
  try {
    if (!fs.existsSync(configPath)) {
      return null;
    }
    const raw = fs.readFileSync(configPath, "utf8");
    let currentSection = "";
    let topModelProvider: string | null = null;
    let topOpenAiBaseUrl: string | null = null;
    let topBaseUrl: string | null = null;
    const providerBaseUrls = new Map<string, string>();

    for (const rawLine of raw.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      if (trimmed.startsWith("[")) {
        const secMatch = /^\[\s*([^\]]+?)\s*\](?:\s*(?:#.*)?)?$/.exec(trimmed);
        if (secMatch?.[1]) {
          currentSection = secMatch[1].trim();
        }
        continue;
      }
      if (currentSection === "") {
        topModelProvider ??= parseTomlStringValue(rawLine, "model_provider");
        topOpenAiBaseUrl ??= parseTomlStringValue(rawLine, "openai_base_url");
        topBaseUrl ??= parseTomlStringValue(rawLine, "base_url");
      } else {
        const providerSecMatch = /^model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(
          currentSection,
        );
        const providerName =
          providerSecMatch?.[1] ?? providerSecMatch?.[2] ?? providerSecMatch?.[3] ?? null;
        if (providerName) {
          const url = parseTomlStringValue(rawLine, "base_url");
          if (url && !providerBaseUrls.has(providerName)) {
            providerBaseUrls.set(providerName, url);
          }
        }
      }
    }

    if (topOpenAiBaseUrl) {
      return topOpenAiBaseUrl;
    }
    if (topBaseUrl) {
      return topBaseUrl;
    }
    if (topModelProvider) {
      return providerBaseUrls.get(topModelProvider) ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

function mirrorCodexFile(name: string, sourceDir: string, targetDir: string): void {
  const srcPath = path.join(sourceDir, name);
  const dstPath = path.join(targetDir, name);
  let srcStat: fs.Stats | null = null;
  try {
    const st = fs.statSync(srcPath);
    if (st.isFile()) {
      srcStat = st;
    }
  } catch {
    srcStat = null;
  }

  if (!srcStat) {
    removeStaleMirrorSymlink(dstPath, targetDir, sourceDir);
    return;
  }

  let dstLstat: fs.Stats | null = null;
  try {
    dstLstat = fs.lstatSync(dstPath);
  } catch {
    dstLstat = null;
  }

  if (dstLstat) {
    if (dstLstat.isSymbolicLink()) {
      try {
        const resolvedLink = path.resolve(targetDir, fs.readlinkSync(dstPath));
        if (resolvedLink === srcPath) {
          return;
        }
        if (isPathWithinDir(resolvedLink, sourceDir)) {
          fs.rmSync(dstPath, { force: true });
        } else {
          return;
        }
      } catch {
        fs.rmSync(dstPath, { force: true });
      }
    } else if (dstLstat.isFile()) {
      if (dstLstat.mtimeMs >= srcStat.mtimeMs) {
        return;
      }
    } else {
      return;
    }
  }

  try {
    fs.symlinkSync(srcPath, dstPath, "file");
  } catch {
    try {
      const content = fs.readFileSync(srcPath);
      writeFileAtomic(dstPath, content, name === "auth.json" ? { mode: 0o600 } : undefined);
    } catch {
      // Non-fatal mirror failure; Codex can still boot with defaults.
    }
  }
}

function pruneHeadlessCleanDisallowedEntries(targetDir: string, sourceDir: string): void {
  for (const name of CODEX_CLEAN_PRUNED_ENTRIES) {
    const dstPath = path.join(targetDir, name);
    try {
      fs.rmSync(dstPath, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }

  for (const name of CODEX_HOST_STATE_ENTRIES) {
    removeStaleMirrorSymlink(path.join(targetDir, name), targetDir, sourceDir);
  }

  try {
    for (const entry of fs.readdirSync(targetDir)) {
      if (/\.sqlite(?:-(?:wal|shm))?$/i.test(entry)) {
        removeStaleMirrorSymlink(path.join(targetDir, entry), targetDir, sourceDir);
      }
    }
  } catch {
    // Ignore readdir errors.
  }
}

function syncSanitizedCodexConfig(
  sourceDir: string,
  targetDir: string,
  platform: NodeJS.Platform,
): void {
  const srcConfigPath = path.join(sourceDir, "config.toml");
  const dstConfigPath = path.join(targetDir, "config.toml");
  let srcStat: fs.Stats | null = null;
  try {
    const st = fs.statSync(srcConfigPath);
    if (st.isFile()) {
      srcStat = st;
    }
  } catch {
    srcStat = null;
  }

  if (!srcStat) {
    try {
      fs.rmSync(dstConfigPath, { force: true });
    } catch {
      // Ignore stale cleanup failure.
    }
    return;
  }

  let sanitized: string;
  try {
    sanitized = sanitizeCodexConfigToml(fs.readFileSync(srcConfigPath, "utf8"));
  } catch {
    return;
  }

  try {
    const existing = fs.lstatSync(dstConfigPath);
    if (
      !existing.isSymbolicLink() &&
      existing.isFile() &&
      (platform === "win32" || (existing.mode & 0o777) === 0o600) &&
      fs.readFileSync(dstConfigPath, "utf8") === sanitized
    ) {
      return;
    }
  } catch {
    // Missing or unreadable target; proceed to atomic write.
  }

  try {
    writeFileAtomic(dstConfigPath, sanitized, { mode: 0o600 });
  } catch {
    // Non-fatal mirror failure; Codex can still boot with defaults.
  }
}

/**
 * Prepares an isolated `CODEX_HOME` under `<kilnHome>/agent-homes/codex` (`inherit_host`, default)
 * or `<kilnHome>/agent-homes/codex-clean` (`headless_clean`):
 * - `inherit_host`: mirrors shared auth/config/extensions from `sourceCodexHome` while excluding history/SQLite.
 * - `headless_clean`: mirrors ONLY `auth.json` + a sanitized `config.toml` (0o600 atomic write) and
 *   actively prunes any stale host customizations or symlinks to host state.
 */
export function prepareIsolatedCodexHome(
  kilnHome: string,
  options?: {
    sourceCodexHome?: string;
    platform?: NodeJS.Platform;
    isolationMode?: BackendIsolationMode;
  },
): string {
  const platform = options?.platform ?? process.platform;
  const isolationMode = options?.isolationMode ?? "inherit_host";
  const inheritDir = resolveIsolatedCodexHome(kilnHome);
  const cleanDir = resolveHeadlessCleanCodexHome(kilnHome);
  const targetDir = isolationMode === "headless_clean" ? cleanDir : inheritDir;

  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    try {
      fs.chmodSync(targetDir, 0o700);
    } catch {
      // Ignore chmod failure on unsupported filesystems.
    }
  }

  const explicitSource = options?.sourceCodexHome?.trim();
  const envSource = process.env.CODEX_HOME?.trim();
  const resolvedEnvSource = envSource && envSource.length > 0 ? path.resolve(envSource) : null;
  const rawSource =
    explicitSource && explicitSource.length > 0
      ? explicitSource
      : resolvedEnvSource && resolvedEnvSource !== inheritDir && resolvedEnvSource !== cleanDir
        ? envSource!
        : path.join(os.homedir(), ".codex");
  const sourceDir = path.resolve(rawSource);

  if (isolationMode === "headless_clean") {
    pruneHeadlessCleanDisallowedEntries(targetDir, sourceDir);
    if (sourceDir === targetDir || !fs.existsSync(sourceDir)) {
      return targetDir;
    }
    mirrorCodexFile("auth.json", sourceDir, targetDir);
    syncSanitizedCodexConfig(sourceDir, targetDir, platform);
    return targetDir;
  }

  if (sourceDir === targetDir || !fs.existsSync(sourceDir)) {
    return targetDir;
  }

  for (const name of CODEX_SHARED_FILES) {
    mirrorCodexFile(name, sourceDir, targetDir);
  }

  for (const dirName of CODEX_SHARED_DIRS) {
    const srcPath = path.join(sourceDir, dirName);
    const dstPath = path.join(targetDir, dirName);
    let srcIsDir = false;
    try {
      srcIsDir = fs.statSync(srcPath).isDirectory();
    } catch {
      srcIsDir = false;
    }

    if (!srcIsDir) {
      removeStaleMirrorSymlink(dstPath, targetDir, sourceDir);
      continue;
    }

    let dstLstat: fs.Stats | null = null;
    try {
      dstLstat = fs.lstatSync(dstPath);
    } catch {
      dstLstat = null;
    }

    if (dstLstat) {
      if (dstLstat.isSymbolicLink()) {
        try {
          const resolvedLink = path.resolve(targetDir, fs.readlinkSync(dstPath));
          if (resolvedLink === srcPath) {
            continue;
          }
          if (isPathWithinDir(resolvedLink, sourceDir)) {
            fs.rmSync(dstPath, { force: true });
          } else {
            continue;
          }
        } catch {
          fs.rmSync(dstPath, { force: true });
        }
      } else {
        continue;
      }
    }

    try {
      fs.symlinkSync(srcPath, dstPath, platform === "win32" ? "junction" : "dir");
    } catch {
      // Ignore unsupported directory symlink permissions gracefully.
    }
  }

  return targetDir;
}
