import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { realpathCanonical, writeFileAtomic } from "../store/fs-atomic.js";
import { buildSanitizedEnv } from "./command-runner.js";
import { inspectGitWorktreeChanges } from "./git-worktree.js";
import { checkScope, normalizeRepoRelativePath } from "./scope.js";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

export type QuarantinedFileKind =
  | "untracked"
  | "tracked_modified"
  | "tracked_deleted"
  | "staged_deleted"
  | "symlink";

export interface QuarantinedFileRecord {
  rel_path: string;
  kind: QuarantinedFileKind;
  backup_rel_path?: string;
  sha256?: string;
  size_bytes?: number;
  symlink_target?: string;
}

export interface QuarantineOutOfScopeInput {
  workspaceRoot: string;
  workspaceMode: "git_worktree" | "scratch_dir";
  outOfScopePaths: readonly string[];
  contractScope: readonly string[];
  quarantineBatchDir: string;
  inputRef?: string;
  reason?: string;
  sourceRunId?: string;
  decisionId?: string;
}

export interface QuarantineOutOfScopeResult {
  quarantined: QuarantinedFileRecord[];
  skipped: string[];
  quarantineBatchDir: string;
  manifestPath: string | null;
}

function isInsideCanonicalDir(canonicalTarget: string, canonicalDir: string): boolean {
  const prefix = canonicalDir.endsWith(path.sep) ? canonicalDir : canonicalDir + path.sep;
  if (process.platform === "win32") {
    const targetLower = canonicalTarget.toLowerCase();
    return (
      targetLower === canonicalDir.toLowerCase() || targetLower.startsWith(prefix.toLowerCase())
    );
  }
  return canonicalTarget === canonicalDir || canonicalTarget.startsWith(prefix);
}

function assertSafeGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.includes("\0") || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("Invalid git ref for quarantine: empty or control characters");
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid git ref for quarantine "${trimmed}": leading "-" is forbidden`);
  }
  return trimmed;
}

async function runGit(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    env: buildSanitizedEnv(),
    maxBuffer: GIT_MAX_BUFFER,
    encoding: "utf8",
    windowsHide: true,
  });
  return stdout;
}

async function isTrackedInRef(cwd: string, ref: string, relPath: string): Promise<boolean> {
  try {
    await runGit(["-C", cwd, "cat-file", "-e", `${ref}:${relPath}`], cwd);
    return true;
  } catch {
    return false;
  }
}

async function isStagedInIndex(cwd: string, relPath: string): Promise<boolean> {
  try {
    const out = await runGit(["-C", cwd, "ls-files", "--cached", "--", relPath], cwd);
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

function areExistingParentsInsideRoot(canonicalRoot: string, relPath: string): boolean {
  const segments = relPath.split("/");
  let cur = canonicalRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cur = path.join(cur, segments[i]!);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return true;
      }
      return false;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return false;
    }
    if (!isInsideCanonicalDir(realpathCanonical(cur), canonicalRoot)) {
      return false;
    }
  }
  return true;
}

function pruneEmptyParentDirs(canonicalRoot: string, startDir: string): void {
  let cur = startDir;
  while (isInsideCanonicalDir(cur, canonicalRoot) && cur !== canonicalRoot) {
    try {
      const entries = fs.readdirSync(cur);
      if (entries.length > 0) {
        break;
      }
      fs.rmdirSync(cur);
      cur = path.dirname(cur);
    } catch {
      break;
    }
  }
}

/**
 * Inspects a `git_worktree` or `scratch_dir` workspace and returns current out-of-scope
 * relative paths (including escaped symlinks) without mutating files.
 */
export async function collectOutOfScopePathsFromWorkspace(input: {
  workspaceRoot: string;
  workspaceMode: "git_worktree" | "scratch_dir";
  contractScope: readonly string[];
  inputRef?: string;
}): Promise<string[]> {
  if (!fs.existsSync(input.workspaceRoot)) {
    return [];
  }
  if (input.workspaceMode === "git_worktree") {
    const safeRef = assertSafeGitRef(input.inputRef || "HEAD");
    const gitChanges = await inspectGitWorktreeChanges(input.workspaceRoot, safeRef);
    return checkScope(gitChanges.changedPaths, input.contractScope).outOfScopePaths;
  }

  const canonicalRoot = realpathCanonical(input.workspaceRoot);
  if (!fs.statSync(canonicalRoot).isDirectory()) {
    return [];
  }
  const visitedDirs = new Set<string>([canonicalRoot]);
  const candidateFiles: string[] = [];
  const symlinks: string[] = [];

  const walk = (dirPath: string, relPrefix: string): void => {
    for (const entry of fs.readdirSync(dirPath).sort()) {
      const relPath = relPrefix.length > 0 ? `${relPrefix}/${entry}` : entry;
      const fullPath = path.join(dirPath, entry);
      const lstat = fs.lstatSync(fullPath);
      if (lstat.isSymbolicLink()) {
        symlinks.push(relPath);
      } else if (lstat.isDirectory()) {
        const resolved = realpathCanonical(fullPath);
        if (!visitedDirs.has(resolved)) {
          visitedDirs.add(resolved);
          walk(resolved, relPath);
        }
      } else {
        candidateFiles.push(relPath);
      }
    }
  };
  walk(canonicalRoot, "");

  const scopeOut = checkScope(candidateFiles, input.contractScope).outOfScopePaths;
  const symlinkOut = symlinks.filter((p) => !checkScope([p], input.contractScope).ok);
  return Array.from(new Set([...scopeOut, ...symlinkOut])).sort();
}

/**
 * Safely archives and removes/restores out-of-scope files from a reused task workspace
 * while preserving forensic copies + manifest under `<task>/quarantine/<batchId>/`.
 */
export async function quarantineOutOfScopeWorkspaceFiles(
  input: QuarantineOutOfScopeInput,
): Promise<QuarantineOutOfScopeResult> {
  if (!fs.existsSync(input.workspaceRoot)) {
    return {
      quarantined: [],
      skipped: [...input.outOfScopePaths],
      quarantineBatchDir: input.quarantineBatchDir,
      manifestPath: null,
    };
  }

  const canonicalRoot = realpathCanonical(input.workspaceRoot);
  if (!fs.statSync(canonicalRoot).isDirectory()) {
    return {
      quarantined: [],
      skipped: [...input.outOfScopePaths],
      quarantineBatchDir: input.quarantineBatchDir,
      manifestPath: null,
    };
  }

  const safeRef =
    input.workspaceMode === "git_worktree" ? assertSafeGitRef(input.inputRef || "HEAD") : "HEAD";

  const uniqueRelPaths: string[] = [];
  const seenRel = new Set<string>();
  const skipped: string[] = [];

  for (const rawPath of input.outOfScopePaths) {
    let relPath: string;
    try {
      relPath = normalizeRepoRelativePath(rawPath);
    } catch {
      skipped.push(rawPath);
      continue;
    }
    if (seenRel.has(relPath)) {
      continue;
    }
    seenRel.add(relPath);
    if (checkScope([relPath], input.contractScope).ok) {
      skipped.push(relPath);
      continue;
    }
    uniqueRelPaths.push(relPath);
  }

  const quarantined: QuarantinedFileRecord[] = [];
  const filesBackupRoot = path.join(input.quarantineBatchDir, "files");

  for (const relPath of uniqueRelPaths) {
    const trackedInBase =
      input.workspaceMode === "git_worktree"
        ? await isTrackedInRef(canonicalRoot, safeRef, relPath)
        : false;

    if (!areExistingParentsInsideRoot(canonicalRoot, relPath)) {
      skipped.push(relPath);
      continue;
    }

    const fullPath = path.join(canonicalRoot, ...relPath.split("/"));
    let lstat: fs.Stats | null = null;
    try {
      lstat = fs.lstatSync(fullPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        skipped.push(relPath);
        continue;
      }
    }

    if (lstat === null) {
      if (input.workspaceMode === "git_worktree") {
        if (trackedInBase) {
          await runGit(
            ["-c", "core.autocrlf=false", "-C", canonicalRoot, "checkout", safeRef, "--", relPath],
            canonicalRoot,
          );
          quarantined.push({ rel_path: relPath, kind: "tracked_deleted" });
          continue;
        }
        if (await isStagedInIndex(canonicalRoot, relPath)) {
          await runGit(
            ["-C", canonicalRoot, "rm", "-f", "--ignore-unmatch", "--cached", "--", relPath],
            canonicalRoot,
          ).catch(() => {});
          quarantined.push({ rel_path: relPath, kind: "staged_deleted" });
          continue;
        }
      }
      skipped.push(relPath);
      continue;
    }

    if (lstat.isSymbolicLink()) {
      const symlinkTarget = fs.readlinkSync(fullPath);
      if (input.workspaceMode === "git_worktree") {
        await runGit(
          ["-C", canonicalRoot, "rm", "-f", "--ignore-unmatch", "--cached", "--", relPath],
          canonicalRoot,
        ).catch(() => {});
      }
      fs.unlinkSync(fullPath);
      if (input.workspaceMode === "git_worktree" && trackedInBase) {
        await runGit(
          ["-c", "core.autocrlf=false", "-C", canonicalRoot, "checkout", safeRef, "--", relPath],
          canonicalRoot,
        );
      } else {
        pruneEmptyParentDirs(canonicalRoot, path.dirname(fullPath));
      }
      quarantined.push({
        rel_path: relPath,
        kind: "symlink",
        symlink_target: symlinkTarget,
      });
      continue;
    }

    if (!lstat.isFile()) {
      skipped.push(relPath);
      continue;
    }

    const canonicalFile = realpathCanonical(fullPath);
    if (!isInsideCanonicalDir(canonicalFile, canonicalRoot)) {
      skipped.push(relPath);
      continue;
    }

    const bytes = fs.readFileSync(canonicalFile);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const backupRelPath = `files/${relPath}`;
    const backupAbsPath = path.join(filesBackupRoot, ...relPath.split("/"));
    writeFileAtomic(backupAbsPath, bytes);

    if (input.workspaceMode === "git_worktree" && trackedInBase) {
      await runGit(
        ["-c", "core.autocrlf=false", "-C", canonicalRoot, "checkout", safeRef, "--", relPath],
        canonicalRoot,
      );
      quarantined.push({
        rel_path: relPath,
        kind: "tracked_modified",
        backup_rel_path: backupRelPath,
        sha256,
        size_bytes: bytes.length,
      });
    } else {
      if (input.workspaceMode === "git_worktree") {
        await runGit(
          ["-C", canonicalRoot, "rm", "-f", "--ignore-unmatch", "--cached", "--", relPath],
          canonicalRoot,
        ).catch(() => {});
      }
      fs.rmSync(fullPath, { force: true });
      pruneEmptyParentDirs(canonicalRoot, path.dirname(fullPath));
      quarantined.push({
        rel_path: relPath,
        kind: "untracked",
        backup_rel_path: backupRelPath,
        sha256,
        size_bytes: bytes.length,
      });
    }
  }

  let manifestPath: string | null = null;
  if (quarantined.length > 0) {
    manifestPath = path.join(input.quarantineBatchDir, "manifest.json");
    const manifest = {
      schema_version: 1,
      quarantined_at: new Date().toISOString(),
      workspace_mode: input.workspaceMode,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.sourceRunId ? { source_run_id: input.sourceRunId } : {}),
      ...(input.decisionId ? { decision_id: input.decisionId } : {}),
      files: quarantined,
    };
    writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  return {
    quarantined,
    skipped,
    quarantineBatchDir: input.quarantineBatchDir,
    manifestPath,
  };
}

export interface AcceptBaselineRecord {
  schema_version: 1;
  contract_version: number;
  head_sha: string;
  dirty_signature: string;
  baseline_dirty_paths: string[];
  recorded_at: string;
}

/**
 * Captures a lightweight status + git diff snapshot of worktree mutations during `accept`.
 */
export async function captureVerifierWorkspaceDiff(
  workspaceRoot: string,
  baselineHeadSha?: string,
): Promise<string> {
  if (!fs.existsSync(workspaceRoot)) {
    return "";
  }
  const canonicalRoot = realpathCanonical(workspaceRoot);
  if (!fs.statSync(canonicalRoot).isDirectory()) {
    return "";
  }
  const safeRef = assertSafeGitRef(baselineHeadSha || "HEAD");
  const statusText = await runGit(["-C", canonicalRoot, "status", "--short"], canonicalRoot).catch(
    () => "",
  );
  const diffText = await runGit(
    ["-c", "core.autocrlf=false", "-C", canonicalRoot, "diff", safeRef],
    canonicalRoot,
  ).catch(() => "");
  const parts: string[] = [];
  if (statusText.trim().length > 0) {
    parts.push(`# git status --short (baseline ${safeRef})\n${statusText.trimEnd()}`);
  }
  if (diffText.trim().length > 0) {
    parts.push(diffText.trimEnd());
  }
  return parts.length > 0 ? `${parts.join("\n\n")}\n` : "";
}

/**
 * Restores a `git_worktree` back to the pre-accept reviewed baseline (`accept-baseline.json`).
 */
export async function restoreWorktreeToAcceptBaseline(input: {
  workspaceRoot: string;
  baseline: AcceptBaselineRecord;
}): Promise<{ restored: boolean; headSha: string; restoredPathsCount: number }> {
  if (!fs.existsSync(input.workspaceRoot)) {
    return { restored: false, headSha: input.baseline.head_sha, restoredPathsCount: 0 };
  }
  const canonicalRoot = realpathCanonical(input.workspaceRoot);
  if (!fs.statSync(canonicalRoot).isDirectory()) {
    return { restored: false, headSha: input.baseline.head_sha, restoredPathsCount: 0 };
  }

  const safeHead = assertSafeGitRef(input.baseline.head_sha || "HEAD");
  const currentChanges = await inspectGitWorktreeChanges(canonicalRoot, safeHead);
  const baselineDirtySet = new Set(input.baseline.baseline_dirty_paths);

  if (baselineDirtySet.size === 0) {
    await runGit(["-C", canonicalRoot, "reset", "--hard", safeHead], canonicalRoot);
    await runGit(["-C", canonicalRoot, "clean", "-fd", "-e", ".kiln"], canonicalRoot);
    return {
      restored: true,
      headSha: safeHead,
      restoredPathsCount: currentChanges.changedPaths.length,
    };
  }

  let restoredPathsCount = 0;
  for (const rawPath of currentChanges.changedPaths) {
    let relPath: string;
    try {
      relPath = normalizeRepoRelativePath(rawPath);
    } catch {
      continue;
    }
    if (baselineDirtySet.has(relPath)) {
      continue;
    }
    if (!areExistingParentsInsideRoot(canonicalRoot, relPath)) {
      continue;
    }
    const trackedInBase = await isTrackedInRef(canonicalRoot, safeHead, relPath);
    if (trackedInBase) {
      await runGit(["-C", canonicalRoot, "reset", safeHead, "--", relPath], canonicalRoot).catch(
        () => {},
      );
      await runGit(
        ["-c", "core.autocrlf=false", "-C", canonicalRoot, "checkout", safeHead, "--", relPath],
        canonicalRoot,
      );
    } else {
      await runGit(
        ["-C", canonicalRoot, "rm", "-f", "--ignore-unmatch", "--cached", "--", relPath],
        canonicalRoot,
      ).catch(() => {});
      const fullPath = path.join(canonicalRoot, ...relPath.split("/"));
      fs.rmSync(fullPath, { force: true, recursive: true });
      pruneEmptyParentDirs(canonicalRoot, path.dirname(fullPath));
    }
    restoredPathsCount += 1;
  }

  return {
    restored: true,
    headSha: safeHead,
    restoredPathsCount,
  };
}
