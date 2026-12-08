import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  GateReportSchema,
  SHA256_HEX_RE,
  type ContractInvariants,
  type GateProbeResult,
  type GateReport,
  type WorkspaceMode,
} from "@kiln/protocol";
import {
  readYamlOptional,
  realpathCanonical,
  writeFileAtomic,
  writeYamlAtomic,
} from "../store/fs-atomic.js";
import type { KilnStore } from "../store/kiln-store.js";
import { runIsolatedExecFile } from "./command-runner.js";
import { evaluateContractInvariants } from "./contract-invariants.js";

const MAX_PROBE_FILE_BYTES = 256 * 1024;
const MAX_FROZEN_PROBES = 12;
const DEFAULT_PROBE_TIMEOUT_MS = 60_000;
const SAFE_BASENAME_RE = /^[a-zA-Z0-9._-]+$/;

export const AcceptProbeEntrySchema = z.object({
  id: z.string().min(1),
  filename: z.string().regex(SAFE_BASENAME_RE),
  sha256: z.string().regex(SHA256_HEX_RE),
  runner: z.enum(["node", "sh"]),
  source_run_id: z.string().min(1),
  created_at: z.string().min(1),
});
export type AcceptProbeEntry = z.infer<typeof AcceptProbeEntrySchema>;

export const AcceptProbeManifestSchema = z.object({
  schema_version: z.literal(1).default(1),
  contract_version: z.number().int().positive(),
  entries: z.array(AcceptProbeEntrySchema).max(MAX_FROZEN_PROBES).default([]),
});
export type AcceptProbeManifest = z.infer<typeof AcceptProbeManifestSchema>;

function normalizeEvidenceProbeRelPath(rawPath: string): string | null {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (trimmed.length === 0 || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    return null;
  }
  const stripped = trimmed.replace(/^(?:\.\/)+/, "");
  const withoutPrefix = stripped.startsWith("evidence/")
    ? stripped.slice("evidence/".length)
    : stripped;
  if (withoutPrefix.length === 0) return null;
  const parts = withoutPrefix.split("/");
  if (parts.some((p) => p.length === 0 || p === "." || p === "..")) {
    return null;
  }
  return withoutPrefix;
}

function resolveProbeRunner(relPath: string): "node" | "sh" | null {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === ".mjs" || ext === ".cjs" || ext === ".js") return "node";
  if (ext === ".sh") return "sh";
  return null;
}

function sanitizeSafeProbeFilename(relPath: string, sha256: string, ext: string): string {
  const base =
    path
      .basename(relPath, ext)
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .slice(0, 40) || "probe";
  return `${base}-${sha256.slice(0, 8)}${ext.toLowerCase()}`;
}

function isInsideDir(canonicalFile: string, canonicalDir: string): boolean {
  const prefix = canonicalDir.endsWith(path.sep) ? canonicalDir : canonicalDir + path.sep;
  return canonicalFile.startsWith(prefix);
}

/**
 * Validates and freezes verifier-submitted reproduction scripts from `runs/<run>/evidence/`
 * into the read-only task-level `accept_probes/` directory with SHA256 integrity manifest.
 */
export function archiveVerifierProbes(input: {
  store: KilnStore;
  taskId: string;
  runDirName: string;
  runId: string;
  contractVersion: number;
  runStartedAtIso: string;
  probeFiles: readonly string[];
}): {
  archived: string[];
  rejected: Array<{ relPath: string; reason: string }>;
} {
  const archived: string[] = [];
  const rejected: Array<{ relPath: string; reason: string }> = [];
  if (input.probeFiles.length === 0) {
    return { archived, rejected };
  }

  const evidenceDir = input.store.paths.runEvidenceDir(input.taskId, input.runDirName);
  if (!fs.existsSync(evidenceDir)) {
    for (const relPath of input.probeFiles) {
      rejected.push({ relPath, reason: "evidence_dir_missing" });
    }
    return { archived, rejected };
  }
  const canonicalEvDir = realpathCanonical(evidenceDir);
  const parsedStartMs = new Date(input.runStartedAtIso).getTime();
  const minAllowedMtimeMs = Number.isFinite(parsedStartMs) ? parsedStartMs - 2_000 : 0;

  const manifestPath = input.store.paths.acceptProbeManifestYaml(input.taskId);
  let existingManifest: AcceptProbeManifest | null = null;
  try {
    existingManifest = readYamlOptional(manifestPath, AcceptProbeManifestSchema);
  } catch {
    for (const relPath of input.probeFiles) {
      rejected.push({ relPath, reason: "manifest_corrupted" });
    }
    return { archived, rejected };
  }
  const baseEntries: AcceptProbeEntry[] =
    existingManifest && existingManifest.contract_version === input.contractVersion
      ? [...existingManifest.entries]
      : [];
  const existingShaSet = new Set(baseEntries.map((e) => e.sha256));

  const probesDir = input.store.paths.acceptProbesDir(input.taskId);
  let probesDirCreated = false;
  const now = new Date().toISOString();

  for (const rawRel of input.probeFiles) {
    if (baseEntries.length >= MAX_FROZEN_PROBES) {
      rejected.push({ relPath: rawRel, reason: "max_frozen_probes_reached" });
      continue;
    }
    const normRel = normalizeEvidenceProbeRelPath(rawRel);
    if (!normRel) {
      rejected.push({ relPath: rawRel, reason: "probe_path_escape" });
      continue;
    }
    const runner = resolveProbeRunner(normRel);
    if (!runner) {
      rejected.push({ relPath: rawRel, reason: "unsupported_probe_extension" });
      continue;
    }

    const candidate = path.resolve(canonicalEvDir, normRel);
    if (!fs.existsSync(candidate)) {
      rejected.push({ relPath: rawRel, reason: "probe_file_missing" });
      continue;
    }

    let realFile: string;
    let stat: fs.Stats;
    try {
      realFile = realpathCanonical(candidate);
      stat = fs.statSync(realFile);
    } catch {
      rejected.push({ relPath: rawRel, reason: "probe_file_missing" });
      continue;
    }

    if (!isInsideDir(realFile, canonicalEvDir)) {
      rejected.push({ relPath: rawRel, reason: "probe_path_escape" });
      continue;
    }
    if (!stat.isFile() || stat.size <= 0) {
      rejected.push({ relPath: rawRel, reason: "probe_file_empty" });
      continue;
    }
    if (stat.size > MAX_PROBE_FILE_BYTES) {
      rejected.push({ relPath: rawRel, reason: "probe_file_too_large" });
      continue;
    }
    if (minAllowedMtimeMs > 0 && stat.mtimeMs < minAllowedMtimeMs) {
      rejected.push({ relPath: rawRel, reason: "probe_timestamp_outside_run" });
      continue;
    }

    const contentStr = fs.readFileSync(realFile).toString("utf8");
    const sha256 = crypto
      .createHash("sha256")
      .update(Buffer.from(contentStr, "utf8"))
      .digest("hex");
    if (existingShaSet.has(sha256)) {
      continue;
    }

    const ext = path.extname(normRel);
    const safeFilename = sanitizeSafeProbeFilename(normRel, sha256, ext);
    if (!probesDirCreated) {
      fs.mkdirSync(probesDir, { recursive: true });
      probesDirCreated = true;
    }
    const targetPath = path.join(probesDir, safeFilename);
    writeFileAtomic(targetPath, contentStr);

    baseEntries.push({
      id: `probe-${sha256.slice(0, 8)}`,
      filename: safeFilename,
      sha256,
      runner,
      source_run_id: input.runId,
      created_at: now,
    });
    existingShaSet.add(sha256);
    archived.push(safeFilename);
  }

  if (
    archived.length > 0 ||
    (existingManifest && existingManifest.contract_version !== input.contractVersion)
  ) {
    writeYamlAtomic(
      manifestPath,
      AcceptProbeManifestSchema.parse({
        schema_version: 1,
        contract_version: input.contractVersion,
        entries: baseEntries,
      }),
      AcceptProbeManifestSchema,
    );
  }

  return { archived, rejected };
}

export interface FrozenProbeDetail extends GateProbeResult {
  id: string;
  passed: boolean;
  integrity_ok: boolean;
}

export interface FrozenProbeTransformContext {
  entry: AcceptProbeEntry;
  absProbePath: string;
  realProbePath: string;
  sourceContent: string;
}

export interface RunFrozenAcceptProbesDetailedInput {
  store: KilnStore;
  taskId: string;
  contractVersion: number;
  cwd: string;
  probeIds?: readonly string[];
  integrityOnly?: boolean;
  timeoutMs?: number;
  maxOutputChars?: number;
  preserveTail?: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  transformOutput?: (rawOutput: string, ctx: FrozenProbeTransformContext) => string;
}

function makeProbeFailure(
  id: string,
  name: string,
  output: string,
  integrityOk: boolean,
): FrozenProbeDetail {
  return {
    id,
    name,
    exit_code: -1,
    duration_ms: 0,
    timed_out: false,
    passed: false,
    integrity_ok: integrityOk,
    output,
  };
}

/**
 * Verifies SHA256 integrity of EVERY entry in `accept_probes/manifest.yaml` (fail-closed on any
 * tamper), then executes frozen probes (optionally filtered by `probeIds`) inside the isolated
 * workspace with `shell: false` and credential stripping.
 */
export async function runFrozenAcceptProbesDetailed(
  input: RunFrozenAcceptProbesDetailedInput,
): Promise<{
  hasProbes: boolean;
  probesOk: boolean;
  integrityOk: boolean;
  results: FrozenProbeDetail[];
}> {
  const failIntegrity = (id: string, name: string, reason: string): FrozenProbeDetail =>
    makeProbeFailure(id, name, `probe integrity check failed: ${reason}`, false);
  const requestedIds = (input.probeIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0);
  let manifest: AcceptProbeManifest | null = null;
  try {
    manifest = readYamlOptional(
      input.store.paths.acceptProbeManifestYaml(input.taskId),
      AcceptProbeManifestSchema,
    );
  } catch {
    return {
      hasProbes: true,
      probesOk: false,
      integrityOk: false,
      results: [failIntegrity("manifest", "manifest.yaml", "invalid manifest")],
    };
  }
  if (
    !manifest ||
    manifest.contract_version !== input.contractVersion ||
    manifest.entries.length === 0
  ) {
    if (requestedIds.length > 0) {
      return {
        hasProbes: false,
        probesOk: false,
        integrityOk: true,
        results: requestedIds.map((id) =>
          makeProbeFailure(
            id,
            id,
            "probe not found: no frozen probes registered for this task",
            true,
          ),
        ),
      };
    }
    return { hasProbes: false, probesOk: true, integrityOk: true, results: [] };
  }

  const probesDir = input.store.paths.acceptProbesDir(input.taskId);
  if (!fs.existsSync(probesDir)) {
    return {
      hasProbes: true,
      probesOk: false,
      integrityOk: false,
      results: manifest.entries.map((entry) =>
        failIntegrity(entry.id, entry.filename, "accept_probes directory missing"),
      ),
    };
  }

  const canonicalProbesDir = realpathCanonical(probesDir);
  const failures: FrozenProbeDetail[] = [];
  const verified: Array<{
    entry: AcceptProbeEntry;
    absProbePath: string;
    realProbePath: string;
    sourceContent: string;
  }> = [];

  for (const entry of manifest.entries) {
    if (!SAFE_BASENAME_RE.test(entry.filename)) {
      failures.push(failIntegrity(entry.id, entry.filename, "unsafe filename"));
      continue;
    }

    const absProbePath = path.resolve(canonicalProbesDir, entry.filename);
    let realProbePath: string;
    try {
      realProbePath = realpathCanonical(absProbePath);
    } catch {
      failures.push(failIntegrity(entry.id, entry.filename, "file missing"));
      continue;
    }

    if (!isInsideDir(realProbePath, canonicalProbesDir)) {
      failures.push(failIntegrity(entry.id, entry.filename, "path escape"));
      continue;
    }

    let rawBytes: Buffer;
    let actualSha: string;
    try {
      const stat = fs.statSync(realProbePath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PROBE_FILE_BYTES) {
        failures.push(failIntegrity(entry.id, entry.filename, "invalid probe file size or type"));
        continue;
      }
      rawBytes = fs.readFileSync(realProbePath);
      actualSha = crypto.createHash("sha256").update(rawBytes).digest("hex");
    } catch {
      failures.push(failIntegrity(entry.id, entry.filename, "unable to read probe file"));
      continue;
    }
    if (actualSha !== entry.sha256) {
      failures.push(
        failIntegrity(
          entry.id,
          entry.filename,
          `sha256 mismatch (expected ${entry.sha256}, got ${actualSha})`,
        ),
      );
      continue;
    }

    verified.push({ entry, absProbePath, realProbePath, sourceContent: rawBytes.toString("utf8") });
  }

  if (failures.length > 0) {
    return { hasProbes: true, probesOk: false, integrityOk: false, results: failures };
  }
  if (input.integrityOnly) {
    return { hasProbes: true, probesOk: true, integrityOk: true, results: [] };
  }

  let selected = verified;
  const results: FrozenProbeDetail[] = [];
  let probesOk = true;
  if (requestedIds.length > 0) {
    const requestedSet = new Set(requestedIds);
    selected = verified.filter(
      (item) => requestedSet.has(item.entry.id) || requestedSet.has(item.entry.filename),
    );
    const matched = new Set(selected.flatMap((item) => [item.entry.id, item.entry.filename]));
    for (const reqId of requestedIds) {
      if (!matched.has(reqId)) {
        probesOk = false;
        results.push(makeProbeFailure(reqId, reqId, "probe not found in manifest", true));
      }
    }
  }

  const maxOutputChars = input.maxOutputChars ?? 1500;
  for (const { entry, absProbePath, realProbePath, sourceContent } of selected) {
    if (entry.runner === "sh" && process.platform === "win32") {
      probesOk = false;
      results.push(
        makeProbeFailure(
          entry.id,
          entry.filename,
          "shell probe (.sh) is not supported on win32",
          true,
        ),
      );
      continue;
    }

    const runnerBin = entry.runner === "node" ? process.execPath : "/bin/sh";
    const execRes = await runIsolatedExecFile(runnerBin, [realProbePath], {
      cwd: input.cwd,
      timeoutMs: input.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      ...(input.env !== undefined ? { env: input.env } : {}),
      extraSafeEnv: { KILN_PROBE_WORKSPACE: input.cwd, KILN_TASK_ID: input.taskId },
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });

    const rawCombined = [execRes.stdout, execRes.stderr]
      .filter((part) => part.length > 0)
      .join("\n");
    const transformed = input.transformOutput
      ? input.transformOutput(rawCombined, { entry, absProbePath, realProbePath, sourceContent })
      : rawCombined;
    const bounded =
      transformed.length > maxOutputChars
        ? input.preserveTail
          ? transformed.slice(-maxOutputChars)
          : transformed.slice(0, maxOutputChars)
        : transformed;
    const passed = execRes.exitCode === 0 && !execRes.timedOut && !execRes.aborted;
    if (!passed) {
      probesOk = false;
    }
    results.push({
      id: entry.id,
      name: entry.filename,
      exit_code: execRes.exitCode,
      duration_ms: execRes.durationMs,
      timed_out: execRes.timedOut,
      passed,
      integrity_ok: true,
      ...(bounded.length > 0 ? { output: bounded } : {}),
    });
  }

  return { hasProbes: true, probesOk, integrityOk: true, results };
}

/**
 * Verifies SHA256 integrity of frozen task acceptance probes and runs them inside the
 * isolated workspace with `shell: false` and credential stripping. Fails closed on tamper.
 */
export async function runFrozenAcceptProbes(input: {
  store: KilnStore;
  taskId: string;
  contractVersion: number;
  cwd: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<{
  hasProbes: boolean;
  probesOk: boolean;
  results: GateProbeResult[];
}> {
  const detailed = await runFrozenAcceptProbesDetailed({ ...input, maxOutputChars: 1500 });
  return {
    hasProbes: detailed.hasProbes,
    probesOk: detailed.probesOk,
    results: detailed.results.map((r) => ({
      name: r.name,
      exit_code: r.exit_code,
      duration_ms: r.duration_ms,
      timed_out: r.timed_out,
      ...(r.output !== undefined ? { output: r.output } : {}),
    })),
  };
}

/**
 * Shared guard for running frozen probes only when deterministic `accept_cmd` succeeded inside a concrete workspace.
 */
export async function runFrozenProbesIfAcceptPassed(input: {
  store: KilnStore;
  taskId: string;
  contractVersion: number;
  stagedOnlySkipped?: boolean;
  acceptCmdPassed: boolean;
  probeCwd: string | undefined;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<{
  probesOk: boolean | undefined;
  probeResults: GateProbeResult[] | undefined;
}> {
  if (
    input.stagedOnlySkipped ||
    !input.acceptCmdPassed ||
    !input.probeCwd ||
    !fs.existsSync(input.probeCwd)
  ) {
    return { probesOk: undefined, probeResults: undefined };
  }
  const probeRun = await runFrozenAcceptProbes({
    store: input.store,
    taskId: input.taskId,
    contractVersion: input.contractVersion,
    cwd: input.probeCwd,
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.env !== undefined ? { env: input.env } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });
  if (!probeRun.hasProbes) {
    return { probesOk: undefined, probeResults: undefined };
  }
  return { probesOk: probeRun.probesOk, probeResults: probeRun.results };
}

/**
 * Formats compact output snippet for subtask-barrier integration verify escalations (including failed frozen probes).
 */
export function formatVerifyFailureTailSnippet(input: {
  stderr: string;
  stdout: string;
  probesOk?: boolean;
  probeResults?: readonly GateProbeResult[];
}): string {
  const cmdSnippet = (input.stderr || input.stdout).trim().slice(-400);
  if (input.probesOk !== false || !input.probeResults || input.probeResults.length === 0) {
    return cmdSnippet;
  }
  const failedLines = input.probeResults
    .filter((p) => p.exit_code !== 0 || p.timed_out)
    .map((p) => `${p.name} (exit=${p.exit_code}): ${p.output ?? ""}`)
    .join("\n")
    .slice(0, 400);
  return [cmdSnippet, failedLines]
    .filter((s) => s.length > 0)
    .join("\n")
    .slice(-400);
}

/**
 * Runs frozen probes (excluding `host_scoped`) and constructs the validated `GateReport`
 * for subtask-barrier integration verify without writing disk state prior to run staleness checks.
 */
export async function evaluateSubtaskVerifyGate(input: {
  store: KilnStore;
  taskId: string;
  runId: string;
  contractVersion: number;
  workspaceMode: WorkspaceMode;
  scopeOk: boolean;
  outOfScopePaths: readonly string[];
  frozenFilesChanged: readonly string[];
  acceptExitCode: number;
  acceptCwd: string | undefined;
  acceptDurationMs: number;
  escalatedToL2: boolean;
  invariants?: ContractInvariants;
  inputRef?: string;
  changedPaths?: readonly string[];
  signal?: AbortSignal;
}): Promise<{
  probesOk: boolean | undefined;
  probeResults: GateProbeResult[] | undefined;
  gateReport: GateReport;
}> {
  const { probesOk, probeResults } = await runFrozenProbesIfAcceptPassed({
    store: input.store,
    taskId: input.taskId,
    contractVersion: input.contractVersion,
    acceptCmdPassed: input.acceptExitCode === 0,
    probeCwd: input.workspaceMode === "host_scoped" ? undefined : input.acceptCwd,
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });
  let invariantsOk: boolean | undefined;
  let invariantFailures: string[] | undefined;
  if (
    input.workspaceMode === "git_worktree" &&
    input.invariants &&
    input.acceptCwd &&
    input.inputRef
  ) {
    const inv = await evaluateContractInvariants({
      worktreePath: input.acceptCwd,
      inputRef: input.inputRef,
      changedPaths: input.changedPaths ?? [],
      invariants: input.invariants,
    });
    invariantsOk = inv.invariantsOk;
    if (inv.failures.length > 0) invariantFailures = inv.failures;
  }
  const gateReport = GateReportSchema.parse({
    schema_version: 1,
    run_id: input.runId,
    contract_version: input.contractVersion,
    schema_ok: true,
    scope_ok: input.scopeOk,
    artifacts_ok: true,
    out_of_scope_paths: [...input.outOfScopePaths],
    frozen_files_changed: [...input.frozenFilesChanged],
    accept_exit_code: input.acceptExitCode,
    ...(probesOk !== undefined ? { probes_ok: probesOk } : {}),
    ...(probeResults !== undefined ? { probe_results: probeResults } : {}),
    ...(invariantsOk !== undefined ? { invariants_ok: invariantsOk } : {}),
    ...(invariantFailures !== undefined ? { invariant_failures: invariantFailures } : {}),
    accept_duration_ms: Math.max(0, input.acceptDurationMs),
    escalated_to_l2: input.escalatedToL2,
    checked_at: new Date().toISOString(),
  });
  return { probesOk, probeResults, gateReport };
}
