import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { TaskCard } from "@kiln/protocol";
import {
  runFrozenAcceptProbesDetailed,
  runIsolatedCommand,
  type FrozenProbeDetail,
  type FrozenProbeTransformContext,
} from "../gate/index.js";
import { assertSafeSegment, realpathCanonical, type KilnStore } from "../store/index.js";
import { ServerHttpError } from "./errors.js";
import { readTaskCardOptional } from "./pending-decisions.js";

const DEFAULT_FAST_PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_FULL_ACCEPT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_TAIL_CHARS = 1_500;
const MAX_FAILING_LINES = 12;
const MAX_FAILING_LINE_CHARS = 300;
const MAX_TRANSFORMED_PROBE_OUTPUT_CHARS = 16_000;

const SOURCE_CODE_LINE_RE =
  /^(?:#!|import\b|export\b|const\b|let\b|var\b|function\b|async\s+function\b|class\b|if\s*\(|else\b|for\s*\(|while\s*\(|return\b|throw\b|try\s*\{|catch\s*\(|set\s+-[euox]|exec\b|local\b|readonly\b|unset\b|exit\s+\d+|[A-Za-z_][A-Za-z0-9_]*=)|(?:process\.exit|process\.env|readFileSync|import\.meta|__filename|__dirname|\brequire\s*\(|=>|\bassert\.[a-zA-Z]+|\bconsole\.[a-zA-Z]+\s*\()/;

const SHELL_TRACE_LINE_RE = /^\++\s+(.+)$/;
const SHELL_ASSIGN_VAR_RE = /^(?:export\s+|local\s+|readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)=/;
const SHELL_TRACE_CMD_RE =
  /^(echo|printf|exit|cat|grep|sed|awk|test|\[|set|export|unset|local|readonly|cd|rm|cp|mv|mkdir|node|sh)\b/;

const CARET_LINE_RE = /^\s*\^+\s*$/;
const ACCEPT_PROBES_URL_RE = /file:\/\/[^\s'")>]*accept_probes(?:[\\/][^\s'")>]*)?/gi;
const ACCEPT_PROBES_PATH_RE = /(?:[A-Za-z]:)?[^\s'")>]*[\\/]accept_probes(?:[\\/][^\s'")>]*)?/gi;
const ACCEPT_PROBES_REL_RE = /\baccept_probes[\\/][^\s'")>]*/gi;

const FAILING_LINE_RE =
  /^(?:\[FAIL\]|FAIL\b|✗|×|❌|AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error:|Expected\b|Received\b|Actual\b|[+-]\s|probe integrity check failed|probe not found|timed out|aborted)|\b(?:FAIL|FAILED|ERROR|ASSERTION|MISMATCH|EXPECTED|RECEIVED|PANIC|EXCEPTION)\b/i;

const DIFF_HEADER_RE =
  /^(?:\+\s*actual\s*-\s*expected|Expected:|Received:|Actual:|AssertionError\b)/i;

export const ProbeCheckRequestSchema = z.object({
  fast: z.boolean().optional(),
  probe_ids: z.array(z.string().min(1)).max(32).optional(),
  timeout_ms: z.number().int().min(1_000).max(300_000).optional(),
});
export type ProbeCheckRequest = z.infer<typeof ProbeCheckRequestSchema>;

export const WbProbeCheckInputSchema = ProbeCheckRequestSchema.extend({
  task_id: z.string().min(1).optional(),
});
export type WbProbeCheckInput = z.infer<typeof WbProbeCheckInputSchema>;

export interface ReadOnlyProbeCheckInput {
  taskId: string;
  fast?: boolean;
  probeIds?: readonly string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface ReadOnlyProbeCheckItem {
  id: string;
  name: string;
  passed: boolean;
  exit_code: number;
  duration_ms: number;
  failing_lines: string[];
  output_tail: string;
}

export interface ReadOnlyAcceptCmdSummary {
  passed: boolean;
  exit_code: number;
  duration_ms: number;
  timed_out: boolean;
  failing_lines: string[];
  output_tail: string;
}

export interface ReadOnlyProbeCheckResult {
  ok: boolean;
  fast: boolean;
  total_probes: number;
  passed_probes: number;
  failed_probes: number;
  results: ReadOnlyProbeCheckItem[];
  accept_cmd?: ReadOnlyAcceptCmdSummary;
}

function safeRealpath(targetPath: string): string | null {
  try {
    return realpathCanonical(targetPath);
  } catch {
    return null;
  }
}

function isInsideOrEqualDir(canonicalTarget: string, canonicalDir: string): boolean {
  const prefix = canonicalDir.endsWith(path.sep) ? canonicalDir : canonicalDir + path.sep;
  return canonicalTarget === canonicalDir || canonicalTarget.startsWith(prefix);
}

function collectReplacementLiterals(
  rawPaths: readonly (string | null | undefined)[],
  replacement: string,
): Array<{ literal: string; replacement: string }> {
  const seen = new Set<string>();
  const out: Array<{ literal: string; replacement: string }> = [];
  const add = (candidate: string | null | undefined): void => {
    if (!candidate || candidate.length === 0 || seen.has(candidate)) {
      return;
    }
    seen.add(candidate);
    out.push({ literal: candidate, replacement });
  };
  for (const p of rawPaths) {
    if (!p) continue;
    add(p);
    add(p.replaceAll("\\", "/"));
    try {
      const href = pathToFileURL(p).href;
      add(href);
      add(decodeURI(href));
    } catch {
      // Ignore non-absolute/unencodable paths.
    }
  }
  return out;
}

/**
 * Strips Kiln internal home/task/accept_probes filesystem paths from untrusted command output.
 */
export function sanitizePathLeakage(
  rawOutput: string,
  store: KilnStore,
  taskId: string,
  extraProbePaths: readonly (string | null | undefined)[] = [],
): string {
  if (rawOutput.length === 0) {
    return "";
  }
  const probesDir = store.paths.acceptProbesDir(taskId);
  const taskDir = store.paths.taskDir(taskId);
  const kilnHome = store.paths.home;

  const replacements = [
    ...collectReplacementLiterals(extraProbePaths, "[frozen-probe]"),
    ...collectReplacementLiterals([probesDir, safeRealpath(probesDir)], "[frozen-probe]"),
    ...collectReplacementLiterals([taskDir, safeRealpath(taskDir)], "[kiln-task]"),
    ...collectReplacementLiterals([kilnHome, safeRealpath(kilnHome)], "[kiln-home]"),
  ].sort((a, b) => b.literal.length - a.literal.length);

  let cleaned = rawOutput.replace(/\r\n/g, "\n");
  for (const item of replacements) {
    if (cleaned.includes(item.literal)) {
      cleaned = cleaned.split(item.literal).join(item.replacement);
    }
  }
  return cleaned
    .replace(ACCEPT_PROBES_URL_RE, "[frozen-probe]")
    .replace(ACCEPT_PROBES_PATH_RE, "[frozen-probe]")
    .replace(ACCEPT_PROBES_REL_RE, "[frozen-probe]");
}

function stripNodeErrorSourcePreviews(
  rawOutput: string,
  probeLocationMarkers: readonly string[],
): string {
  const lines = rawOutput.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineNumMatch = /:(\d+)(?::\d+)?\s*$/.exec(line);
    const matchesProbe =
      lineNumMatch !== null &&
      (line.includes("accept_probes") ||
        probeLocationMarkers.some((marker) => marker.length > 0 && line.includes(marker)));

    if (matchesProbe && lineNumMatch) {
      let caretIdx = -1;
      for (let look = 2; look <= 4 && i + look < lines.length; look += 1) {
        if (CARET_LINE_RE.test(lines[i + look]!)) {
          caretIdx = i + look;
          break;
        }
      }
      if (caretIdx !== -1) {
        out.push(`[frozen-probe]:${lineNumMatch[1]}`);
        i = caretIdx;
        continue;
      }
    }
    out.push(line);
  }

  return out.join("\n");
}

function redactLeakedProbeSource(
  cleaned: string,
  sourceContent: string,
  runner?: "node" | "sh",
): string {
  const normalizedSource = sourceContent.replace(/\r\n/g, "\n").trim();
  let working = cleaned;
  if (normalizedSource.length >= 16 && working.includes(normalizedSource)) {
    working = working.split(normalizedSource).join("[probe-source-redacted]");
  }

  const sourceLines = sourceContent
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (sourceLines.length === 0) {
    return working;
  }

  const sourceLineSet = new Set(sourceLines);
  const shellAssignedVars = new Set<string>();
  const shellCommandVerbs = new Set<string>();
  for (const line of sourceLines) {
    const assignMatch = SHELL_ASSIGN_VAR_RE.exec(line);
    if (assignMatch?.[1]) {
      shellAssignedVars.add(assignMatch[1]);
    }
    const cmdMatch = SHELL_TRACE_CMD_RE.exec(line);
    if (cmdMatch?.[1]) {
      shellCommandVerbs.add(cmdMatch[1]);
    }
  }

  const consecutivePairs = new Set<string>();
  for (let i = 0; i + 1 < sourceLines.length; i += 1) {
    const a = sourceLines[i]!;
    const b = sourceLines[i + 1]!;
    if (a.length >= 8 || b.length >= 8) {
      consecutivePairs.add(`${a}\u0000${b}`);
    }
  }

  const outputLines = working.split("\n");
  const redactedIdx = new Set<number>();

  const nonEmptyIndices: number[] = [];
  for (let i = 0; i < outputLines.length; i += 1) {
    if (outputLines[i]!.trim().length > 0) {
      nonEmptyIndices.push(i);
    }
  }
  for (let k = 0; k + 1 < nonEmptyIndices.length; k += 1) {
    const idxA = nonEmptyIndices[k]!;
    const idxB = nonEmptyIndices[k + 1]!;
    const pairKey = `${outputLines[idxA]!.trim()}\u0000${outputLines[idxB]!.trim()}`;
    if (consecutivePairs.has(pairKey)) {
      redactedIdx.add(idxA);
      redactedIdx.add(idxB);
    }
  }

  for (let i = 0; i < outputLines.length; i += 1) {
    const trimmed = outputLines[i]!.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (trimmed.length >= 8 && sourceLineSet.has(trimmed) && SOURCE_CODE_LINE_RE.test(trimmed)) {
      redactedIdx.add(i);
      continue;
    }
    const traceMatch = SHELL_TRACE_LINE_RE.exec(trimmed);
    if (traceMatch?.[1]) {
      const traceCandidate = traceMatch[1].trim();
      if (sourceLineSet.has(traceCandidate)) {
        redactedIdx.add(i);
        continue;
      }
      const assignMatch = SHELL_ASSIGN_VAR_RE.exec(traceCandidate);
      if (assignMatch?.[1] && shellAssignedVars.has(assignMatch[1])) {
        redactedIdx.add(i);
        continue;
      }
      if (runner === "sh") {
        const cmdMatch = SHELL_TRACE_CMD_RE.exec(traceCandidate);
        if (cmdMatch?.[1] && shellCommandVerbs.has(cmdMatch[1])) {
          redactedIdx.add(i);
        }
      }
    }
  }

  if (redactedIdx.size === 0) {
    return working;
  }

  const collapsed: string[] = [];
  let prevWasRedacted = false;
  for (let i = 0; i < outputLines.length; i += 1) {
    if (redactedIdx.has(i)) {
      if (!prevWasRedacted) {
        collapsed.push("[probe-source-redacted]");
        prevWasRedacted = true;
      }
    } else {
      collapsed.push(outputLines[i]!);
      prevWasRedacted = false;
    }
  }
  return collapsed.join("\n");
}

/**
 * Redacts probe filesystem paths, Node exception source-line previews, and echoed probe source code.
 */
export function sanitizeProbeOutputForReadOnly(
  rawOutput: string,
  store: KilnStore,
  taskId: string,
  ctx?: FrozenProbeTransformContext,
): string {
  if (rawOutput.length === 0) {
    return "";
  }
  const locationMarkers = ctx ? [ctx.realProbePath, ctx.absProbePath] : [];
  const withoutPreview = stripNodeErrorSourcePreviews(rawOutput, locationMarkers);
  const withoutPaths = sanitizePathLeakage(withoutPreview, store, taskId, locationMarkers);
  if (ctx?.sourceContent) {
    return redactLeakedProbeSource(withoutPaths, ctx.sourceContent, ctx.entry.runner);
  }
  return withoutPaths;
}

/**
 * Extracts concise failing lines / assertion diffs from sanitized probe or accept_cmd output.
 */
export function extractFailingLines(
  sanitizedOutput: string,
  passed: boolean,
  maxLines = MAX_FAILING_LINES,
): string[] {
  if (passed) {
    return [];
  }
  const lines = sanitizedOutput
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== "[probe-source-redacted]");
  if (lines.length === 0) {
    return [];
  }

  const picked: string[] = [];
  let carryDiffLines = 0;
  for (const line of lines) {
    if (picked.length >= maxLines) {
      break;
    }
    if (DIFF_HEADER_RE.test(line)) {
      picked.push(line.slice(0, MAX_FAILING_LINE_CHARS));
      carryDiffLines = 2;
      continue;
    }
    if (carryDiffLines > 0) {
      picked.push(line.slice(0, MAX_FAILING_LINE_CHARS));
      carryDiffLines -= 1;
      continue;
    }
    if (FAILING_LINE_RE.test(line)) {
      picked.push(line.slice(0, MAX_FAILING_LINE_CHARS));
    }
  }

  if (picked.length > 0) {
    return picked;
  }
  return lines.slice(-Math.min(maxLines, 8)).map((line) => line.slice(0, MAX_FAILING_LINE_CHARS));
}

/**
 * Extracts the bounded trailing output snippet from already-sanitized output.
 */
export function extractOutputTail(
  sanitizedOutput: string,
  maxChars = MAX_OUTPUT_TAIL_CHARS,
): string {
  const trimmed = sanitizedOutput.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return trimmed.slice(-maxChars).trim();
}

function resolveSafeTaskProbeCwd(store: KilnStore, card: TaskCard): string {
  const taskId = card.id;
  if (card.workspace_mode === "git_worktree") {
    const wsDir = store.paths.workspaceDir(taskId);
    const candidate = path.join(wsDir, "worktree");
    if (!fs.existsSync(candidate)) {
      throw new ServerHttpError(409, {
        error: "workspace_not_ready",
        taskId,
        message: `Workspace worktree for task "${taskId}" does not exist yet`,
      });
    }
    const canonicalWsDir = safeRealpath(wsDir);
    const canonicalCandidate = safeRealpath(candidate);
    if (
      !canonicalWsDir ||
      !canonicalCandidate ||
      !fs.statSync(canonicalCandidate).isDirectory() ||
      !isInsideOrEqualDir(canonicalCandidate, canonicalWsDir)
    ) {
      throw new ServerHttpError(409, {
        error: "workspace_not_ready",
        taskId,
        message: `Workspace worktree for task "${taskId}" is invalid or unavailable`,
      });
    }
    return canonicalCandidate;
  }

  if (card.workspace_mode === "scratch_dir") {
    const wsDir = store.paths.workspaceDir(taskId);
    if (!fs.existsSync(wsDir)) {
      throw new ServerHttpError(409, {
        error: "workspace_not_ready",
        taskId,
        message: `Scratch workspace for task "${taskId}" does not exist yet`,
      });
    }
    const canonicalRoot = safeRealpath(store.paths.workspacesDir);
    const canonicalWs = safeRealpath(wsDir);
    if (
      !canonicalRoot ||
      !canonicalWs ||
      !fs.statSync(canonicalWs).isDirectory() ||
      !isInsideOrEqualDir(canonicalWs, canonicalRoot)
    ) {
      throw new ServerHttpError(409, {
        error: "workspace_not_ready",
        taskId,
        message: `Scratch workspace for task "${taskId}" is invalid or unavailable`,
      });
    }
    return canonicalWs;
  }

  throw new ServerHttpError(400, {
    error: "unsupported_workspace_mode",
    workspaceMode: card.workspace_mode,
    message: `Probe check is only supported for git_worktree and scratch_dir tasks (got "${card.workspace_mode}")`,
  });
}

function toReadOnlyProbeItem(
  detail: FrozenProbeDetail,
  store: KilnStore,
  taskId: string,
): ReadOnlyProbeCheckItem {
  const sanitizedOut = detail.integrity_ok
    ? (detail.output ?? "")
    : sanitizePathLeakage(detail.output ?? "", store, taskId);
  const outputTail = extractOutputTail(sanitizedOut);
  const failingLines = extractFailingLines(sanitizedOut, detail.passed);
  if (!detail.passed && failingLines.length === 0 && detail.timed_out) {
    failingLines.push("probe timed out");
  }
  return {
    id: detail.id,
    name: detail.name,
    passed: detail.passed,
    exit_code: detail.exit_code,
    duration_ms: detail.duration_ms,
    failing_lines: failingLines,
    output_tail: outputTail,
  };
}

/**
 * Read-only frozen probe proxy for workers, HTTP API, and CLI (`kiln probe-check`).
 * Verifies SHA256 integrity of every manifest entry (fail-closed if tampered) and NEVER
 * returns `accept_probes/` paths or probe script source code.
 */
export async function runReadOnlyProbeCheck(
  store: KilnStore,
  input: ReadOnlyProbeCheckInput,
): Promise<ReadOnlyProbeCheckResult> {
  const safeTaskId = assertSafeSegment(input.taskId, "taskId");
  const card = readTaskCardOptional(store, safeTaskId);
  if (!card) {
    throw new ServerHttpError(404, {
      error: "task_not_found",
      taskId: safeTaskId,
      message: `Task "${safeTaskId}" does not exist`,
    });
  }

  const cwd = resolveSafeTaskProbeCwd(store, card);
  const fast = input.fast ?? true;
  const probeTimeoutMs = input.timeoutMs ?? DEFAULT_FAST_PROBE_TIMEOUT_MS;

  let acceptCmdSummary: ReadOnlyAcceptCmdSummary | undefined;
  if (!fast) {
    // Verify frozen probe integrity BEFORE executing accept_cmd (fail-closed on tamper).
    const preCheck = await runFrozenAcceptProbesDetailed({
      store,
      taskId: safeTaskId,
      contractVersion: card.contract_version,
      cwd,
      integrityOnly: true,
    });
    if (!preCheck.integrityOk) {
      const results = preCheck.results.map((detail) =>
        toReadOnlyProbeItem(detail, store, safeTaskId),
      );
      return {
        ok: false,
        fast,
        total_probes: results.length,
        passed_probes: 0,
        failed_probes: results.length,
        results,
      };
    }

    const cmdRes = await runIsolatedCommand(card.contract.accept_cmd, {
      cwd,
      timeoutMs: input.timeoutMs ?? DEFAULT_FULL_ACCEPT_TIMEOUT_MS,
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    const rawCmdOut = [cmdRes.stdout, cmdRes.stderr].filter((part) => part.length > 0).join("\n");
    const sanitizedCmdOut = sanitizePathLeakage(rawCmdOut, store, safeTaskId);
    const acceptPassed = cmdRes.exitCode === 0 && !cmdRes.timedOut && !cmdRes.aborted;
    const acceptFailingLines = extractFailingLines(sanitizedCmdOut, acceptPassed);
    if (!acceptPassed && acceptFailingLines.length === 0 && cmdRes.timedOut) {
      acceptFailingLines.push("accept_cmd timed out");
    }
    acceptCmdSummary = {
      passed: acceptPassed,
      exit_code: cmdRes.exitCode,
      duration_ms: cmdRes.durationMs,
      timed_out: cmdRes.timedOut,
      failing_lines: acceptFailingLines,
      output_tail: extractOutputTail(sanitizedCmdOut),
    };
  }

  const probeRun = await runFrozenAcceptProbesDetailed({
    store,
    taskId: safeTaskId,
    contractVersion: card.contract_version,
    cwd,
    ...(input.probeIds !== undefined ? { probeIds: input.probeIds } : {}),
    timeoutMs: probeTimeoutMs,
    maxOutputChars: MAX_TRANSFORMED_PROBE_OUTPUT_CHARS,
    preserveTail: true,
    ...(input.env !== undefined ? { env: input.env } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    transformOutput: (raw, ctx) => sanitizeProbeOutputForReadOnly(raw, store, safeTaskId, ctx),
  });

  const results = probeRun.results.map((detail) => toReadOnlyProbeItem(detail, store, safeTaskId));
  const totalProbes = results.length;
  const passedProbes = results.filter((item) => item.passed).length;
  const failedProbes = totalProbes - passedProbes;
  const ok =
    probeRun.probesOk &&
    failedProbes === 0 &&
    (acceptCmdSummary === undefined || acceptCmdSummary.passed);

  return {
    ok,
    fast,
    total_probes: totalProbes,
    passed_probes: passedProbes,
    failed_probes: failedProbes,
    results,
    ...(acceptCmdSummary !== undefined ? { accept_cmd: acceptCmdSummary } : {}),
  };
}
