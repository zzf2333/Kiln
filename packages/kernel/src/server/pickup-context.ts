import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  RunEventSchema,
  type RunMeta,
  type SpaceConfig,
  type StageId,
  type TaskCard,
} from "@kiln/protocol";
import { buildSanitizedEnv } from "../gate/command-runner.js";
import { realpathCanonical } from "../store/fs-atomic.js";
import { readNdjsonValidated, type KilnStore } from "../store/index.js";
import { compactHandoffSection } from "./handoff-compactor.js";

const execFileAsync = promisify(execFile);

const STATIC_VERIFIER_PLAYBOOK_CANDIDATES = [
  "scripts/smoke.sh",
  "scripts/verify.sh",
  "VERIFY.md",
  "docs/verify.md",
] as const;

const HUNG_TOOL_DETAIL_RE = /\(hung tool:\s*(.+)\)\s*$/;

function toPosixRel(relPath: string): string {
  return relPath.replace(/\\/g, "/");
}

function resolveRepoSafeFile(
  repoRoot: string,
  relPath: string,
): { rel: string; abs: string } | null {
  const trimmed = relPath.trim();
  if (!trimmed || path.isAbsolute(trimmed)) {
    return null;
  }
  const posixRel = toPosixRel(trimmed);
  if (posixRel.startsWith("/") || posixRel.split("/").some((seg) => seg === "..")) {
    return null;
  }
  if (!fs.existsSync(repoRoot)) {
    return null;
  }
  const realRoot = realpathCanonical(repoRoot);
  const abs = path.resolve(realRoot, trimmed);
  if (!fs.existsSync(abs)) {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }
  const realAbs = realpathCanonical(abs);
  if (realAbs !== realRoot && !realAbs.startsWith(`${realRoot}${path.sep}`)) {
    return null;
  }
  return {
    rel: toPosixRel(path.relative(realRoot, realAbs)),
    abs: realAbs,
  };
}

function findVerifySkillInDir(repoRoot: string, skillsRelDir: string): string | undefined {
  const absSkillsDir = path.join(repoRoot, skillsRelDir);
  if (!fs.existsSync(absSkillsDir)) {
    return undefined;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absSkillsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const matching = entries
    .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && /^verify(?:$|[-_])/i.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  for (const name of matching) {
    const resolved = resolveRepoSafeFile(repoRoot, path.posix.join(skillsRelDir, name, "SKILL.md"));
    if (resolved) {
      return resolved.rel;
    }
  }
  return undefined;
}

/**
 * Discovers a repository-local verifier playbook or smoke script (`SKILL.md` / `scripts/smoke.sh`).
 */
export function detectSuggestedVerifierPlaybookPath(repoPath: string): string | undefined {
  const fromAgents = findVerifySkillInDir(repoPath, ".agents/skills");
  if (fromAgents) return fromAgents;

  const fromClaude = findVerifySkillInDir(repoPath, ".claude/skills");
  if (fromClaude) return fromClaude;

  for (const candidate of STATIC_VERIFIER_PLAYBOOK_CANDIDATES) {
    const resolved = resolveRepoSafeFile(repoPath, candidate);
    if (resolved) {
      return resolved.rel;
    }
  }
  return undefined;
}

/**
 * Builds the `plan` pointer or `accept` inline playbook section from `space.verifier_playbook_path`
 * (or auto-discovered repo skill), fail-closed against traversal/symlink escapes.
 */
export function resolveVerifierPlaybookSection(params: {
  cwd: string;
  space?: SpaceConfig | null;
  stage: StageId;
}): string {
  if (params.stage !== "accept" && params.stage !== "plan") {
    return "";
  }
  const configured = params.space?.verifier_playbook_path?.trim();
  const candidate = configured || detectSuggestedVerifierPlaybookPath(params.cwd);
  if (!candidate) {
    return "";
  }
  const safe = resolveRepoSafeFile(params.cwd, candidate);
  if (!safe) {
    return "";
  }
  if (params.stage === "plan") {
    return [
      `## 项目级真实验收剧本指针`,
      `- 仓库验证剧本路径：\`${safe.rel}\`（制定验证方案与 \`Re-plan if\` 前请先核查该真实入口，避免重造或遗漏关键检查）`,
    ].join("\n");
  }

  if (/\.(md|markdown|txt)$/i.test(safe.rel)) {
    try {
      const raw = fs.readFileSync(safe.abs, "utf8").trim();
      if (raw.length > 0) {
        const body = compactHandoffSection(raw, 8_000, safe.abs);
        return [
          `## 项目级真实验收剧本 (${safe.rel})`,
          `- 请优先按下方项目级验收剧本执行真实入口核查与取证（原文路径：\`${safe.abs}\`）：`,
          ``,
          body,
        ].join("\n");
      }
    } catch {
      return "";
    }
  }

  return [
    `## 项目级真实验收剧本 (${safe.rel})`,
    `- 仓库可执行验证脚本路径：\`${safe.abs}\`（请在只读前提下按需执行或对照其检查项逐一核验，严禁改动脚本本身）`,
  ].join("\n");
}

function formatLineLimitedBlock(text: string, maxLines = 20): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) return "";
  if (lines.length <= maxLines) {
    return lines.join("\n");
  }
  return [...lines.slice(0, maxLines), `... (+${lines.length - maxLines} 行已省略)`].join("\n");
}

async function runGitReadOnly(cwd: string, args: readonly string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
      env: buildSanitizedEnv(),
      encoding: "utf8",
      timeout: 3_000,
      maxBuffer: 256 * 1024,
    });
    return stdout.trim();
  } catch {
    return "";
  }
}

function collectHistoricalHungToolCommands(
  store: KilnStore,
  taskId: string,
  priorRuns: ReadonlyArray<{ dirName: string; meta: RunMeta }>,
): string[] {
  const seen = new Set<string>();
  const collected: string[] = [];

  for (let i = priorRuns.length - 1; i >= 0 && collected.length < 3; i -= 1) {
    const r = priorRuns[i]!;
    const evPath = store.paths.runEventsNdjson(taskId, r.dirName);
    if (!fs.existsSync(evPath)) continue;

    const events = readNdjsonValidated(evPath, RunEventSchema);
    let lastOpenTool: { name: string; target?: string } | null = null;

    for (const ev of events) {
      if (ev.kind === "tool") {
        lastOpenTool =
          ev.phase === "end"
            ? null
            : { name: ev.name, ...(ev.target ? { target: ev.target } : {}) };
        continue;
      }
      if (ev.kind === "message" || ev.kind === "thinking" || ev.kind === "exit") {
        lastOpenTool = null;
        continue;
      }
      if (ev.kind === "stall_warning" && ev.phase === "aborted") {
        const fromDetail = ev.detail ? HUNG_TOOL_DETAIL_RE.exec(ev.detail)?.[1]?.trim() : undefined;
        const fromEvent = lastOpenTool
          ? `${lastOpenTool.name}${lastOpenTool.target ? `: ${lastOpenTool.target.replace(/\s+/g, " ").trim()}` : ""}`
          : undefined;
        const fingerprint = (fromDetail || fromEvent)?.slice(0, 180);
        if (fingerprint && !seen.has(fingerprint)) {
          seen.add(fingerprint);
          collected.push(fingerprint);
        }
      }
    }
  }
  return collected;
}

/**
 * Computes a zero-persistence, derived handoff summary for rework/resume `implement` dispatches
 * straight from Git working tree state and historical stall fingerprints.
 */
export async function buildDerivedPickupSummary(params: {
  store: KilnStore;
  card: TaskCard;
  cwd: string;
  stage: StageId;
  round: number;
  priorRuns: ReadonlyArray<{ dirName: string; meta: RunMeta }>;
  baseRef?: string | null;
}): Promise<string | null> {
  const { store, card, cwd, stage, round, priorRuns, baseRef } = params;
  const hasPriorExecution = priorRuns.some(
    (r) =>
      r.meta.stage === "implement" ||
      r.meta.stage === "verify" ||
      r.meta.stage === "accept" ||
      r.meta.stage === "review",
  );
  if (stage !== "implement" || (round < 2 && !hasPriorExecution)) {
    return null;
  }

  let statusBlock = "";
  let diffStatBlock = "";
  if (card.workspace_mode === "git_worktree" && cwd && fs.existsSync(cwd)) {
    statusBlock = formatLineLimitedBlock(await runGitReadOnly(cwd, ["status", "--porcelain"]));
    const trimmedRef = baseRef?.trim();
    if (
      trimmedRef &&
      trimmedRef !== "worktree" &&
      trimmedRef !== "HEAD" &&
      !trimmedRef.startsWith("-")
    ) {
      diffStatBlock = formatLineLimitedBlock(
        await runGitReadOnly(cwd, ["diff", "--stat", `${trimmedRef}..HEAD`]),
      );
    }
  }

  const hungTools = collectHistoricalHungToolCommands(store, card.id, priorRuns);
  if (!statusBlock && !diffStatBlock && hungTools.length === 0) {
    return null;
  }

  const sections: string[] = [];
  if (diffStatBlock) {
    sections.push(
      `- 相对基线已提交变更（\`git diff --stat\`）：\n\`\`\`\n${diffStatBlock}\n\`\`\``,
    );
  }
  if (statusBlock) {
    sections.push(
      `- 当前工作区未提交/未跟踪现场（\`git status --porcelain\`）：\n\`\`\`\n${statusBlock}\n\`\`\``,
    );
  }
  if (hungTools.length > 0) {
    sections.push(
      `- ⚠️ 历史停滞挂死命令（**严禁原样复跑**，须拆分子命令、加非阻塞参数或显式超时）：\n${hungTools.map((t) => `  - \`${t}\``).join("\n")}`,
    );
  }
  return compactHandoffSection(sections.join("\n"), 2_000);
}
