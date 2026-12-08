import { execFileSync } from "node:child_process";
import fs from "node:fs";
import {
  parseFrontmatterMarkdown,
  type DiagnoseNetCodeSurvival,
  type DiagnoseRootCauseTagCounts,
  type DiagnoseUsageSummary,
} from "@kiln/protocol";
import {
  toUsageTurnRow,
  type DiagnosedRunDiskData,
  type TaskDiagnoseDiskBundle,
  type UsageTurnRow,
} from "../store/index.js";
import { computeUsageSnapshot } from "./pending-decisions.js";

const GIT_TIMEOUT_MS = 5_000;

export function zeroUsageSummary(): DiagnoseUsageSummary {
  return {
    raw_tokens: 0,
    effective_tokens: 0,
    input_tokens: 0,
    cached_input_tokens: 0,
    uncached_input_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    cost_usd: 0,
  };
}

export function addUsageSummaries(
  a: DiagnoseUsageSummary,
  b: DiagnoseUsageSummary,
): DiagnoseUsageSummary {
  return {
    raw_tokens: a.raw_tokens + b.raw_tokens,
    effective_tokens: a.effective_tokens + b.effective_tokens,
    input_tokens: a.input_tokens + b.input_tokens,
    cached_input_tokens: a.cached_input_tokens + b.cached_input_tokens,
    uncached_input_tokens: a.uncached_input_tokens + b.uncached_input_tokens,
    cache_write_tokens: a.cache_write_tokens + b.cache_write_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    reasoning_tokens: a.reasoning_tokens + b.reasoning_tokens,
    cost_usd: Number((a.cost_usd + b.cost_usd).toFixed(8)),
  };
}

export function zeroTagCounts(): DiagnoseRootCauseTagCounts {
  return {
    回执格式错: 0,
    门禁失忆: 0,
    探针未明: 0,
    超时挂死: 0,
  };
}

function normalizeTouchedPath(rawPath: string, cwd?: string): string {
  let normalized = rawPath.trim().replaceAll("\\", "/");
  if (cwd) {
    const cleanCwd = cwd.replaceAll("\\", "/").replace(/\/+$/, "");
    if (normalized.startsWith(`${cleanCwd}/`)) {
      normalized = normalized.slice(cleanCwd.length + 1);
    }
  }
  return normalized.replace(/^\.\//, "");
}

function runGitReadOnly(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
    });
  } catch {
    return null;
  }
}

function parseGitNumstatTotal(output: string): number {
  let total = 0;
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 2) continue;
    const added = Number(parts[0]);
    const deleted = Number(parts[1]);
    if (Number.isFinite(added) && added >= 0) total += added;
    if (Number.isFinite(deleted) && deleted >= 0) total += deleted;
  }
  return total;
}

export function computeNetCodeSurvival(
  bundle: TaskDiagnoseDiskBundle,
  runs: readonly DiagnosedRunDiskData[],
): DiagnoseNetCodeSurvival {
  const implementRuns = runs.filter((r) => !r.rateLimited && r.runMeta?.stage === "implement");
  const repoDir =
    bundle.worktreePath ??
    (bundle.space?.repo_path && fs.existsSync(bundle.space.repo_path)
      ? bundle.space.repo_path
      : null);

  if (repoDir && implementRuns.length > 0) {
    const orderedRefs: string[] = [];
    for (const run of implementRuns) {
      const ref = run.runMeta?.input_ref?.trim();
      if (ref && orderedRefs[orderedRefs.length - 1] !== ref) {
        orderedRefs.push(ref);
      }
    }

    let deliverRef: string | undefined;
    for (let i = bundle.stateEvents.length - 1; i >= 0; i -= 1) {
      const ev = bundle.stateEvents[i];
      if (ev?.type === "done" && ev.deliver_ref) {
        deliverRef = ev.deliver_ref;
        break;
      }
    }

    const headRef = bundle.worktreePath
      ? runGitReadOnly(repoDir, ["rev-parse", "HEAD"])?.trim()
      : undefined;
    const candidateFinal = deliverRef ?? headRef;
    if (candidateFinal && orderedRefs[orderedRefs.length - 1] !== candidateFinal) {
      orderedRefs.push(candidateFinal);
    }

    if (orderedRefs.length >= 2) {
      const allReachable = orderedRefs.every(
        (ref) => runGitReadOnly(repoDir, ["cat-file", "-e", `${ref}^{commit}`]) !== null,
      );
      if (allReachable) {
        const baseRef = orderedRefs[0]!;
        const finalRef = orderedRefs[orderedRefs.length - 1]!;
        const netOut = runGitReadOnly(repoDir, ["diff", "--numstat", baseRef, finalRef]);
        if (netOut !== null) {
          const netDiffLines = parseGitNumstatTotal(netOut);
          let grossChurnLines = 0;
          let stepOk = true;
          for (let i = 0; i < orderedRefs.length - 1; i += 1) {
            const stepOut = runGitReadOnly(repoDir, [
              "diff",
              "--numstat",
              orderedRefs[i]!,
              orderedRefs[i + 1]!,
            ]);
            if (stepOut === null) {
              stepOk = false;
              break;
            }
            grossChurnLines += parseGitNumstatTotal(stepOut);
          }
          if (stepOk && bundle.worktreePath && !deliverRef) {
            const dirtyOut = runGitReadOnly(repoDir, ["diff", "--numstat", finalRef]);
            if (dirtyOut !== null) {
              grossChurnLines += parseGitNumstatTotal(dirtyOut);
            }
          }
          if (stepOk) {
            const rate =
              grossChurnLines > 0
                ? Math.min(1, netDiffLines / grossChurnLines)
                : netDiffLines > 0
                  ? 1
                  : null;
            return {
              rate,
              method: "git_diff",
              numerator: netDiffLines,
              denominator: grossChurnLines,
            };
          }
        }
      }
    }
  }

  const allTouched = new Set<string>();
  let denominator = 0;

  for (const run of implementRuns) {
    const cwd = run.runMeta?.cwd;
    const perRun = new Set<string>();
    for (const ev of run.events) {
      if (ev.kind === "file_write") {
        const norm = normalizeTouchedPath(ev.path, cwd);
        if (norm) perRun.add(norm);
      }
    }
    if (perRun.size === 0 && run.receiptRaw) {
      try {
        const fm = parseFrontmatterMarkdown(run.receiptRaw).frontmatter;
        if (Array.isArray(fm.changed_paths)) {
          for (const p of fm.changed_paths) {
            if (typeof p === "string") {
              const norm = normalizeTouchedPath(p, cwd);
              if (norm) perRun.add(norm);
            }
          }
        }
      } catch {
        // Ignore unparseable receipt frontmatter in proxy fallback.
      }
    }
    denominator += perRun.size;
    for (const p of perRun) {
      allTouched.add(p);
    }
  }

  if (denominator === 0) {
    return {
      rate: null,
      method: "unavailable",
      numerator: 0,
      denominator: 0,
    };
  }

  return {
    rate: Math.min(1, allTouched.size / denominator),
    method: "file_write_proxy",
    numerator: allTouched.size,
    denominator,
  };
}

export function computeChatOverheadUsage(bundle: TaskDiagnoseDiskBundle): DiagnoseUsageSummary {
  const dedupedTurns = new Map<string, UsageTurnRow>();

  for (const entry of bundle.chatUsageEntries) {
    if (entry.stage !== null) continue;
    const key = `${entry.run_id}\0${entry.event.turnId}`;
    dedupedTurns.set(
      key,
      toUsageTurnRow(
        {
          runId: entry.run_id,
          taskId: entry.task_id,
          stage: null,
          rosterRole: entry.roster_role,
          sessionReused: entry.session_reused,
        },
        entry.event,
      ),
    );
  }

  for (const row of bundle.sqliteCrossCheck.chatOverheadTurns) {
    const key = `${row.run_id}\0${row.turn_id}`;
    if (!dedupedTurns.has(key)) {
      dedupedTurns.set(key, row);
    }
  }

  const rows = Array.from(dedupedTurns.values());
  if (rows.length === 0) {
    return zeroUsageSummary();
  }

  let inputTokens = 0;
  let cachedInputTokens = 0;
  let uncachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;

  for (const r of rows) {
    const uncached = Math.max(0, r.input_tokens - r.cached_input_tokens);
    const cacheWrite = r.cache_write_tokens ?? 0;
    const reasoning = r.reasoning_tokens ?? 0;
    inputTokens += r.input_tokens;
    cachedInputTokens += r.cached_input_tokens;
    uncachedInputTokens += uncached;
    cacheWriteTokens += cacheWrite;
    outputTokens += r.output_tokens;
    reasoningTokens += reasoning;
  }

  const snap = computeUsageSnapshot(rows, bundle.pricing);
  return {
    raw_tokens: inputTokens + cacheWriteTokens + outputTokens,
    effective_tokens: uncachedInputTokens + cacheWriteTokens + outputTokens,
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    uncached_input_tokens: uncachedInputTokens,
    cache_write_tokens: cacheWriteTokens,
    output_tokens: outputTokens,
    reasoning_tokens: reasoningTokens,
    cost_usd: Number(snap.costUsd.toFixed(8)),
  };
}
