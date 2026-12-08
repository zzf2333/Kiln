import fs from "node:fs";
import path from "node:path";
import {
  AcceptVerificationReportSchema,
  GateReportSchema,
  RunEventSchema,
  parseAndValidateReceipt,
  type GateReport,
  type ReceiptKind,
  type RoleId,
  type RunMeta,
  type StageId,
  type TaskCard,
} from "@kiln/protocol";
import { isReadOnlyRole } from "../backend/index.js";
import { runIsolatedCommand } from "../gate/index.js";
import {
  computeGateFailureFingerprint,
  computeReviewerFailureFingerprint,
  computeVerifierFailureFingerprint,
} from "../state/index.js";
import {
  ensureDir,
  readNdjsonValidated,
  readYamlOptional,
  writeFileAtomic,
  type KilnStore,
} from "../store/index.js";
import { readOptionalText } from "./pending-decisions.js";
import {
  buildAssistantTurnTexts,
  detectShellSyntaxIssue,
  isShellLaunchOrSyntaxFailure,
  stripOuterMarkdownFence,
  unwrapShellCommandInvocation,
} from "./orchestrator-soft-steer.js";

/**
 * Maps an agent role to its receipt schema kind, or `null` if the role uses none.
 */
export function resolveReceiptKindForRole(role: RoleId): ReceiptKind | null {
  switch (role) {
    case "worker":
      return "worker";
    case "reviewer":
    case "verifier":
    case "triage":
    case "advisor":
      return role;
    default:
      return null;
  }
}

/**
 * Extracts YAML-frontmatter receipt markdown candidates from an assistant turn text.
 */
export function extractCandidateReceiptMarkdowns(turnText: string): string[] {
  const cleaned = stripOuterMarkdownFence(turnText).replace(
    /([^\r\n])---\r?\n(?=run_id\s*:)/g,
    "$1\n---\n",
  );
  const lines = cleaned.split(/\r?\n/);
  const startLines: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() !== "---") {
      continue;
    }
    let hasRunId = false;
    let hasClosingFence = false;
    const lookaheadLimit = Math.min(lines.length, i + 28);
    for (let j = i + 1; j < lookaheadLimit; j++) {
      const lineTrim = lines[j]!.trim();
      if (lineTrim === "---") {
        hasClosingFence = true;
        break;
      }
      if (/^run_id\s*:/.test(lineTrim)) {
        hasRunId = true;
      }
    }
    if (hasRunId && hasClosingFence) {
      startLines.push(i);
    }
  }

  if (startLines.length === 0) {
    return [];
  }

  const candidates: string[] = [];
  for (let k = 0; k < startLines.length; k++) {
    const start = startLines[k]!;
    const end = k + 1 < startLines.length ? startLines[k + 1]! : lines.length;
    const slice = lines.slice(start, end).join("\n").trim();
    if (slice.length > 0) {
      candidates.push(slice);
    }
  }
  return candidates;
}

/**
 * Materializes a validated read-only receipt from recorded assistant message events when MCP is disabled.
 */
export function materializeReadOnlyReceiptFromMessages(
  store: KilnStore,
  taskId: string,
  runDirName: string,
  runMeta: RunMeta,
  mcpEnabled: boolean,
): string | null {
  if (mcpEnabled || (!isReadOnlyRole(runMeta.role) && runMeta.role !== "verifier")) {
    return null;
  }
  const receiptKind = resolveReceiptKindForRole(runMeta.role);
  if (receiptKind === null) {
    return null;
  }
  const receiptPath = store.paths.receiptMd(taskId, runDirName);
  if (fs.existsSync(receiptPath)) {
    return null;
  }

  const eventsPath = store.paths.runEventsNdjson(taskId, runDirName);
  const events = fs.existsSync(eventsPath) ? readNdjsonValidated(eventsPath, RunEventSchema) : [];
  const turnTexts = buildAssistantTurnTexts(events);
  for (let t = turnTexts.length - 1; t >= 0; t--) {
    const candidates = extractCandidateReceiptMarkdowns(turnTexts[t]!);
    for (let c = candidates.length - 1; c >= 0; c--) {
      const candidate = candidates[c]!;
      const parsed = parseAndValidateReceipt(receiptKind, candidate);
      if (
        parsed.ok &&
        parsed.frontmatter.run_id === runMeta.run_id &&
        parsed.frontmatter.contract_version === runMeta.contract_version
      ) {
        writeFileAtomic(receiptPath, `${candidate.trim()}\n`);
        return `${candidate.trim()}\n`;
      }
    }
  }
  return null;
}

/**
 * Detects whether a failed verifier run halted due to shell launch/syntax error rather than product behavior.
 */
export async function detectVerifierCommandExecutionError(params: {
  store: KilnStore;
  getGitWorktreeDir: (taskId: string) => string;
  taskId: string;
  runDirName: string;
  card: TaskCard;
  runCwd?: string;
}): Promise<{ command: string; exit_code: number | null; detail: string } | null> {
  const { store, getGitWorktreeDir, taskId, runDirName, card, runCwd } = params;
  const acceptCmd = card.contract.accept_cmd?.trim();
  if (acceptCmd) {
    const cmdSyntaxErr = await detectShellSyntaxIssue(acceptCmd);
    if (cmdSyntaxErr) {
      return {
        command: acceptCmd,
        exit_code: 2,
        detail: cmdSyntaxErr.slice(0, 600),
      };
    }
    const cwd =
      runCwd ||
      (card.workspace_mode === "git_worktree"
        ? getGitWorktreeDir(taskId)
        : store.paths.workspaceDir(taskId));
    if (fs.existsSync(cwd)) {
      const res = await runIsolatedCommand(acceptCmd, { cwd, timeoutMs: 10_000 }).catch(() => null);
      if (res) {
        const combined = (res.stderr || res.stdout).trim();
        if (
          res.exitCode === 126 ||
          res.exitCode === 127 ||
          isShellLaunchOrSyntaxFailure(res.exitCode, combined)
        ) {
          return {
            command: acceptCmd,
            exit_code: res.exitCode,
            detail: (combined || `Command exited with code ${String(res.exitCode)}`).slice(0, 600),
          };
        }
      }
    }
  }

  const eventsPath = store.paths.runEventsNdjson(taskId, runDirName);
  const events = fs.existsSync(eventsPath) ? readNdjsonValidated(eventsPath, RunEventSchema) : [];
  let lastNonMcpToolEnd: {
    name: string;
    target?: string;
    isError?: boolean;
    exitCode?: number;
    detail?: string;
  } | null = null;
  for (const ev of events) {
    if (ev.kind === "tool" && ev.phase === "end" && !/(?:^|\.|__)(?:wb_|mcp)/i.test(ev.name)) {
      lastNonMcpToolEnd = ev;
    }
  }

  if (lastNonMcpToolEnd && lastNonMcpToolEnd.isError) {
    if (isShellLaunchOrSyntaxFailure(lastNonMcpToolEnd.exitCode, lastNonMcpToolEnd.detail ?? "")) {
      return {
        command: lastNonMcpToolEnd.target ?? lastNonMcpToolEnd.name,
        exit_code: lastNonMcpToolEnd.exitCode ?? null,
        detail: (lastNonMcpToolEnd.detail ?? "command execution error").slice(0, 600),
      };
    }
    if (lastNonMcpToolEnd.target && /sh|bash|zsh|cmd|exec|command/i.test(lastNonMcpToolEnd.name)) {
      const syntaxErr = await detectShellSyntaxIssue(lastNonMcpToolEnd.target);
      if (syntaxErr) {
        return {
          command: unwrapShellCommandInvocation(lastNonMcpToolEnd.target).slice(0, 300),
          exit_code: lastNonMcpToolEnd.exitCode ?? 2,
          detail: syntaxErr.slice(0, 600),
        };
      }
    }
  }

  return null;
}

export function buildWorkerDropboxReceiptPath(store: KilnStore, runId: string): string {
  const safeId = runId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(store.paths.home, "run", "receipt-dropbox", `${safeId}.md`);
}

/**
 * Returns the outside-of-tasks dropbox receipt path for non-MCP `worker` sessions,
 * ensuring the directory exists and avoiding exposing `<kilnHome>/tasks/<id>/runs/...` paths.
 */
export function resolveWorkerDropboxReceiptPath(store: KilnStore, runId: string): string {
  const dropboxPath = buildWorkerDropboxReceiptPath(store, runId);
  ensureDir(path.dirname(dropboxPath));
  return dropboxPath;
}

function isValidCanonicalWorkerReceipt(
  raw: string | null,
  expectedRunId: string,
  expectedContractVersion?: number,
): boolean {
  if (!raw || raw.trim().length === 0) return false;
  const parsed = parseAndValidateReceipt("worker", raw);
  if (!parsed.ok) return false;
  if (parsed.frontmatter.run_id !== expectedRunId) return false;
  if (
    expectedContractVersion !== undefined &&
    parsed.frontmatter.contract_version !== expectedContractVersion
  ) {
    return false;
  }
  return true;
}

/**
 * Atomically archives a receipt written to the non-MCP worker dropbox into the run's
 * canonical `RECEIPT.md` path. Preserves an already-valid canonical receipt, while
 * allowing a non-symlink non-empty dropbox submission to repair a stale invalid canonical receipt.
 */
export function syncWorkerDropboxReceipt(
  store: KilnStore,
  taskId: string,
  runDirName: string,
  runId: string,
  options?: { contractVersion?: number },
): boolean {
  const dropboxPath = buildWorkerDropboxReceiptPath(store, runId);
  const canonicalPath = store.paths.receiptMd(taskId, runDirName);
  const canonicalExists = fs.existsSync(canonicalPath);
  if (
    canonicalExists &&
    isValidCanonicalWorkerReceipt(readOptionalText(canonicalPath), runId, options?.contractVersion)
  ) {
    fs.rmSync(dropboxPath, { force: true });
    return true;
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dropboxPath);
  } catch {
    return canonicalExists;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    fs.rmSync(dropboxPath, { force: true });
    return canonicalExists;
  }
  const content = readOptionalText(dropboxPath);
  if (!content || content.trim().length === 0) {
    if (canonicalExists) {
      fs.rmSync(dropboxPath, { force: true });
    }
    return canonicalExists;
  }
  writeFileAtomic(canonicalPath, content);
  fs.rmSync(dropboxPath, { force: true });
  return true;
}

export function cleanupWorkerDropboxReceipt(store: KilnStore, runId: string): void {
  fs.rmSync(buildWorkerDropboxReceiptPath(store, runId), { force: true });
}

export interface RunSliceItem {
  dirName: string;
  meta: RunMeta;
}

/**
 * Counts consecutive matching gate failures backward across the current task segment.
 */
export function countConsecutiveSameGateFailures(params: {
  store: KilnStore;
  taskId: string;
  segmentRuns: readonly RunSliceItem[];
  currentRunId: string;
  currentReport: GateReport;
}): number {
  const { store, taskId, segmentRuns, currentRunId, currentReport } = params;
  const currentFp = computeGateFailureFingerprint(currentReport);
  if (!currentFp) return 0;
  const currentIdx = segmentRuns.findIndex((r) => r.meta.run_id === currentRunId);
  const slice = currentIdx >= 0 ? segmentRuns.slice(0, currentIdx + 1) : segmentRuns;

  let count = 0;
  for (let i = slice.length - 1; i >= 0; i--) {
    const r = slice[i]!;
    if (r.meta.run_id === currentRunId) {
      count += 1;
      continue;
    }
    if (r.meta.stage === "advise" || r.meta.stage === "triage") continue;
    if (r.meta.stage === "implement") {
      const prevGate = readYamlOptional(store.paths.gateYaml(taskId, r.dirName), GateReportSchema);
      const prevFp = prevGate ? computeGateFailureFingerprint(prevGate) : null;
      if (prevFp === currentFp) {
        count += 1;
        continue;
      }
      break;
    }
    break;
  }
  return count;
}

/**
 * Counts consecutive matching `review` or `accept` failures backward across the current task segment.
 */
export function countConsecutiveSameStageFailures(params: {
  store: KilnStore;
  taskId: string;
  card: TaskCard;
  segmentRuns: readonly RunSliceItem[];
  currentRunId: string;
  targetStage: "review" | "accept";
  skipStages: ReadonlySet<StageId>;
  currentFp: string | null;
}): number {
  const { store, taskId, card, segmentRuns, currentRunId, targetStage, skipStages, currentFp } =
    params;
  if (!currentFp) return 0;
  const currentIdx = segmentRuns.findIndex((r) => r.meta.run_id === currentRunId);
  const slice = currentIdx >= 0 ? segmentRuns.slice(0, currentIdx + 1) : segmentRuns;
  const currentStepIndex = currentIdx >= 0 ? segmentRuns[currentIdx]!.meta.step_index : undefined;

  let count = 0;
  for (let i = slice.length - 1; i >= 0; i--) {
    const r = slice[i]!;
    if (r.meta.run_id === currentRunId) {
      count += 1;
      continue;
    }
    if (r.meta.stage === "advise" || r.meta.stage === "triage") continue;
    if (skipStages.has(r.meta.stage)) continue;
    if (r.meta.stage !== targetStage) break;
    if (
      currentStepIndex !== undefined &&
      r.meta.step_index !== undefined &&
      r.meta.step_index !== currentStepIndex
    ) {
      continue;
    }
    const raw = readOptionalText(store.paths.receiptMd(taskId, r.dirName));
    if (!raw) continue;
    let prevFp: string | null;
    if (targetStage === "review") {
      const parsed = parseAndValidateReceipt("reviewer", raw);
      if (
        !parsed.ok ||
        parsed.frontmatter.run_id !== r.meta.run_id ||
        parsed.frontmatter.contract_version !== card.contract_version
      ) {
        continue;
      }
      prevFp = computeReviewerFailureFingerprint(parsed.frontmatter, parsed.body);
    } else {
      const parsed = parseAndValidateReceipt("verifier", raw);
      if (
        !parsed.ok ||
        parsed.frontmatter.run_id !== r.meta.run_id ||
        parsed.frontmatter.contract_version !== card.contract_version
      ) {
        continue;
      }
      const report = readYamlOptional(
        store.paths.runAcceptReportYaml(taskId, r.dirName),
        AcceptVerificationReportSchema,
      );
      if (report && !report.gate_ok) continue;
      prevFp = computeVerifierFailureFingerprint(parsed.frontmatter, parsed.body);
    }
    if (prevFp === currentFp) {
      count += 1;
      continue;
    }
    break;
  }
  return count;
}
