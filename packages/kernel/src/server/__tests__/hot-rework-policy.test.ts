import { describe, expect, it, vi } from "vitest";
import {
  AcceptVerificationReportSchema,
  GateReportSchema,
  TaskCardSchema,
  type AcceptEvidencePolicy,
  type TaskCard,
} from "@kiln/protocol";
import { FakeBackend } from "../../backend/index.js";
import {
  isReceiptSchemaOnlyGateFailure,
  shouldForceColdImplementSession,
  shouldPreferSequentialAcceptBeforeReview,
} from "../accept-guidance.js";
import {
  buildReceiptSchemaRepairMessage,
  buildWarmReworkDeltaMessage,
  decideImplementSessionMode,
} from "../hot-rework-policy.js";
import {
  DEFAULT_CROSS_STAGE_REWORK_TTL_MS,
  DEFAULT_WARM_CACHE_TTL_MS,
  WarmSessionPool,
  type WarmSessionEntry,
} from "../orchestrator-warm-pool.js";

function makeCard(
  ov?: Partial<{
    title: string;
    goal: string;
    end: string;
    scope: string[];
    accept_entry: TaskCard["contract"]["accept_entry"];
    evidence_policy: AcceptEvidencePolicy;
    workflow: TaskCard["workflow"];
  }>,
): TaskCard {
  const now = "2026-12-08T10:00:00Z";
  return TaskCardSchema.parse({
    schema_version: 1,
    id: "t-hr",
    title: ov?.title ?? "Kernel storage index refactor",
    space: "kiln",
    priority: "P1",
    track: "L2",
    workspace_mode: "git_worktree",
    parent: null,
    depends_on: [],
    ...(ov?.workflow !== undefined ? { workflow: ov.workflow } : {}),
    contract_version: 1,
    contract: {
      goal: ov?.goal ?? "Refactor SQLite index planner and unit tests",
      end: ov?.end ?? "All kernel store tests pass",
      accept_cmd: "pnpm --filter @kiln/kernel test",
      accept_files_hash: "a".repeat(64),
      scope: ov?.scope ?? ["packages/kernel/src/store/**"],
      ...(ov?.accept_entry !== undefined ? { accept_entry: ov.accept_entry } : {}),
      ...(ov?.evidence_policy !== undefined ? { evidence_policy: ov.evidence_policy } : {}),
      deliver: { mode: "merge_main", cmd: null },
      human_accept: false,
      external_actions: "ask",
    },
    limits: { retries_per_stage: 3, review_rounds: 3, advisor_calls: 2, max_tokens: 5_000_000 },
    created_at: now,
    updated_at: now,
  });
}

function makeGate(ov?: Partial<ReturnType<typeof GateReportSchema.parse>>) {
  return GateReportSchema.parse({
    schema_version: 1,
    run_id: "run-1",
    contract_version: 1,
    schema_ok: true,
    scope_ok: true,
    artifacts_ok: true,
    out_of_scope_paths: [],
    frozen_files_changed: [],
    accept_exit_code: 0,
    accept_duration_ms: 120,
    escalated_to_l2: false,
    checked_at: "2026-12-08T10:05:00Z",
    ...ov,
  });
}

function makeEntry(backend: FakeBackend, ov?: Partial<WarmSessionEntry>): WarmSessionEntry {
  return {
    taskId: "t-w",
    stageSlot: "implement:default",
    sessionRef: { backendId: "fake", sessionId: "s-1" },
    sessionKey: "sk-1",
    backend,
    backendId: "fake",
    agent: "codex",
    model: "gpt-5.4",
    cwd: "/tmp/wt",
    rosterRoleId: "main_dev",
    contractVersion: 1,
    lastRunId: "run-1",
    reuseCount: 0,
    lastContextPercent: 35,
    lastUsedAtMs: 1_000_000,
    ...ov,
  };
}

const queryOf = (taskId: string) => ({
  taskId,
  stageSlot: "implement:default",
  backendId: "fake",
  agent: "codex",
  model: "gpt-5.4",
  cwd: "/tmp/wt",
  rosterRoleId: "main_dev",
  contractVersion: 1,
});

describe("shouldForceColdImplementSession", () => {
  const ok = { hasConsecutiveGateFailure: false, consecutiveAcceptFailures: 0 };

  it.each([
    ["healthy r4 ctx 42%", { ...ok, round: 4, contextPercent: 42 }, false],
    [
      "healthy r7 ctx 74.9%",
      { ...ok, round: 7, consecutiveAcceptFailures: 1, contextPercent: 74.9 },
      false,
    ],
    ["healthy r9 ctx 50%", { ...ok, round: 9, contextPercent: 50 }, false],
    ["no ctx r4", { ...ok, round: 4 }, false],
    ["null ctx r7", { ...ok, round: 7, contextPercent: null }, false],
    ["ctx 75% at r2", { ...ok, round: 2, contextPercent: 75 }, true],
    [
      "custom threshold 60%",
      { ...ok, round: 2, contextPercent: 60, coldContextThreshold: 60 },
      true,
    ],
    [
      "consecutive gate fail",
      {
        round: 2,
        hasConsecutiveGateFailure: true,
        consecutiveAcceptFailures: 0,
        contextPercent: 12,
      },
      true,
    ],
    [
      "2 accept fails",
      {
        round: 2,
        hasConsecutiveGateFailure: false,
        consecutiveAcceptFailures: 2,
        contextPercent: 18,
      },
      true,
    ],
    ["no ctx fallback r8", { ...ok, round: 8 }, true],
    ["null ctx fallback r8", { ...ok, round: 8, contextPercent: null }, true],
    ["legacyForceRound 4 hit", { ...ok, round: 4, legacyForceRound: 4 }, true],
    ["legacyForceRound 4 miss", { ...ok, round: 3, legacyForceRound: 4 }, false],
  ] as const)("%s -> %s", (_name, input, expected) => {
    expect(shouldForceColdImplementSession(input)).toBe(expected);
  });
});

describe("shouldPreferSequentialAcceptBeforeReview", () => {
  const svc = (name: string, p: boolean) => [
    { name, cmd: "pnpm dev", needs_port: p, depends_on: [], ready_timeout_ms: 30_000 },
  ];

  it.each<[string, TaskCard, AcceptEvidencePolicy | undefined, boolean]>([
    ["visual policy", makeCard(), { kind: "visual", min_images: 1, source: "tui_or_render" }, true],
    ["artifacts policy", makeCard(), { kind: "artifacts", min_files: 1 }, true],
    [
      "card visual policy",
      makeCard({ evidence_policy: { kind: "visual", min_images: 2, source: "browser" } }),
      undefined,
      true,
    ],
    [
      "desktop_app",
      makeCard({
        accept_entry: {
          kind: "desktop_app",
          services: svc("app", false),
          required_capability: "desktop_gui",
        },
      }),
      undefined,
      true,
    ],
    [
      "http browser",
      makeCard({
        accept_entry: {
          kind: "http_server",
          services: svc("web", true),
          observe_http: true,
          required_capability: "browser",
        },
      }),
      undefined,
      true,
    ],
    [
      "web UI scope",
      makeCard({
        title: "BoardView layout polish",
        goal: "Refine modal spacing",
        scope: ["apps/web/src/views/BoardView.tsx"],
      }),
      { kind: "none" },
      true,
    ],
    [
      "Chinese TUI render",
      makeCard({
        title: "终端 TUI K 线图渲染与 Kitty 输出",
        goal: "真实终端 demo 验证无重影",
        scope: ["src/tui/chart.ts"],
      }),
      { kind: "none" },
      true,
    ],
    [
      "SVG visual demo",
      makeCard({
        title: "Interactive visual demo",
        goal: "Render SVG sparkline",
        scope: ["packages/charts/src/sparkline.ts"],
      }),
      { kind: "none" },
      true,
    ],
    ["pure backend store", makeCard(), { kind: "none" }, false],
    [
      "HTTP API via CLI",
      makeCard({
        title: "JWT refresh middleware",
        goal: "Token rotation verified via curl",
        scope: ["packages/kernel/src/server/http-api.ts"],
        accept_entry: {
          kind: "http_server",
          services: svc("api", true),
          observe_http: true,
          required_capability: "cli",
        },
      }),
      { kind: "none" },
      false,
    ],
    [
      "pure CLI/DAG lib",
      makeCard({
        title: "DAG wave scheduler",
        goal: "Reject cyclic graphs",
        scope: ["packages/kernel/src/server/subtask-slicing-policy.ts"],
        accept_entry: { kind: "cli_binary", entry_hint: "kiln probe", required_capability: "cli" },
      }),
      { kind: "none" },
      false,
    ],
  ])("%s -> %s", (_label, card, evidencePolicy, expected) => {
    expect(
      shouldPreferSequentialAcceptBeforeReview({
        card,
        ...(evidencePolicy !== undefined ? { evidencePolicy } : {}),
      }),
    ).toBe(expected);
  });
});

describe("isReceiptSchemaOnlyGateFailure", () => {
  it("matches only short-circuited receipt schema failures without scope/frozen violations", () => {
    const g = makeGate({
      schema_ok: false,
      scope_ok: false,
      artifacts_ok: false,
      accept_exit_code: -1,
      schema_errors: ["Missing required Markdown section: 改动说明"],
    });
    expect(isReceiptSchemaOnlyGateFailure(g)).toBe(true);
    expect(isReceiptSchemaOnlyGateFailure({ ...g, schema_ok: true })).toBe(false);
    expect(isReceiptSchemaOnlyGateFailure({ ...g, accept_exit_code: 1 })).toBe(false);
    expect(isReceiptSchemaOnlyGateFailure({ ...g, schema_errors: [] })).toBe(false);
    expect(isReceiptSchemaOnlyGateFailure({ ...g, schema_errors: ["   "] })).toBe(false);
    expect(isReceiptSchemaOnlyGateFailure({ ...g, out_of_scope_paths: ["README.md"] })).toBe(false);
    expect(isReceiptSchemaOnlyGateFailure({ ...g, frozen_files_changed: ["a.test.ts"] })).toBe(
      false,
    );
  });
});

describe("WarmSessionPool cross-stage rework preservation", () => {
  it("preserves sleeping implement session across 25min accept/review via preserveForRework and refreshTtl", () => {
    expect(DEFAULT_CROSS_STAGE_REWORK_TTL_MS).toBe(30 * 60_000);
    let clockMs = 1_000_000;
    const backend = new FakeBackend({ defaultTurnScript: [] });
    const cancelSpy = vi.spyOn(backend, "cancel").mockResolvedValue(undefined);
    const pool = new WarmSessionPool({ now: () => clockMs, realpathFn: (p) => p });

    pool.park(
      makeEntry(backend, { taskId: "t-x", lastContextPercent: 48, lastUsedAtMs: clockMs }),
      DEFAULT_WARM_CACHE_TTL_MS,
    );
    expect(pool.hasPreservedReworkSession("t-x", "implement:default", clockMs)).toBe(false);
    expect(pool.peekContextPercent("t-x", "implement:default", clockMs)).toBe(48);

    clockMs += 4 * 60_000;
    expect(pool.preserveForRework("t-x", "implement:default")).toBe(true);
    expect(pool.hasPreservedReworkSession("t-x", "implement:default", clockMs)).toBe(true);
    expect(pool.hasPreservedReworkSession("t-x", undefined, clockMs)).toBe(true);

    clockMs += 25 * 60_000;
    expect(pool.hasWarmSession("t-x", clockMs, DEFAULT_WARM_CACHE_TTL_MS, "implement")).toBe(true);
    expect(pool.peekContextPercent("t-x", "implement:default", clockMs)).toBe(48);
    expect(pool.peekWarmEntry("t-x", "implement:default", clockMs)).toMatchObject({
      lastRunId: "run-1",
      lastContextPercent: 48,
      reuseCount: 0,
      preservedForRework: true,
    });

    expect(pool.refreshTtl("t-x", "implement:default", DEFAULT_CROSS_STAGE_REWORK_TTL_MS)).toBe(
      true,
    );
    clockMs += 20 * 60_000;
    expect(pool.takeMatching(queryOf("t-x"), clockMs)?.sessionRef.sessionId).toBe("s-1");
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it("supports custom contextPercentLimit, rejects expired refresh/peek, and shields preserved LRU entries", () => {
    let clockMs = 1_000_000;
    const backend = new FakeBackend({ defaultTurnScript: [] });
    const cancelSpy = vi.spyOn(backend, "cancel").mockResolvedValue(undefined);
    const pool = new WarmSessionPool({
      maxIdleSessions: 2,
      now: () => clockMs,
      realpathFn: (p) => p,
    });
    const park = (taskId: string, sid: string, ttl: number, ctx = 35) =>
      pool.park(
        makeEntry(backend, {
          taskId,
          sessionRef: { backendId: "fake", sessionId: sid },
          lastContextPercent: ctx,
          lastUsedAtMs: clockMs,
        }),
        ttl,
      );

    park("t-68", "s-68", DEFAULT_CROSS_STAGE_REWORK_TTL_MS, 68);
    expect(
      pool.takeMatching(queryOf("t-68"), clockMs, DEFAULT_WARM_CACHE_TTL_MS, {
        contextPercentLimit: 75,
      })?.sessionRef.sessionId,
    ).toBe("s-68");

    park("t-68d", "s-def", DEFAULT_CROSS_STAGE_REWORK_TTL_MS, 68);
    expect(pool.takeMatching(queryOf("t-68d"), clockMs)).toBeNull();
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    park("t-keep", "s-keep", DEFAULT_CROSS_STAGE_REWORK_TTL_MS);
    clockMs += 10_000;
    park("t-e1", "s-e1", DEFAULT_WARM_CACHE_TTL_MS);
    clockMs += 10_000;
    park("t-e2", "s-e2", DEFAULT_WARM_CACHE_TTL_MS);
    expect(pool.hasPreservedReworkSession("t-keep", "implement:default", clockMs)).toBe(true);
    expect(pool.hasWarmSession("t-e1", clockMs)).toBe(false);
    expect(pool.hasWarmSession("t-e2", clockMs)).toBe(true);

    clockMs += DEFAULT_WARM_CACHE_TTL_MS + 1_000;
    expect(pool.refreshTtl("t-e2", "implement:default", DEFAULT_CROSS_STAGE_REWORK_TTL_MS)).toBe(
      false,
    );
    expect(pool.peekContextPercent("t-e2", "implement:default", clockMs)).toBeNull();
  });
});

describe("hot-rework-policy", () => {
  it("selects warm_receipt_repair with sanitized schema_errors and anti-rework guardrails", () => {
    const schemaGate = makeGate({
      schema_ok: false,
      scope_ok: false,
      artifacts_ok: false,
      accept_exit_code: -1,
      schema_errors: [
        "Missing required Markdown section: 改动说明 at /Users/me/.kiln/tasks/t-1/runs/001-implement/RECEIPT.md",
        "changed_paths: Expected array, received string",
      ],
    });
    const d = decideImplementSessionMode({
      round: 2,
      hasWarmSession: true,
      contextPercent: 45,
      hasConsecutiveGateFailure: false,
      consecutiveAcceptFailures: 0,
      lastGate: schemaGate,
      delta: {
        taskId: "t-1",
        runId: "run-2",
        contractVersion: 1,
        round: 2,
        parentRunId: "run-1",
        receiptPath: "/tmp/kiln/tasks/t-1/runs/002-implement/RECEIPT.md",
        mcpEnabled: false,
        boardRefs: ["#3 [gate/fail] receipt schema missing 改动说明"],
      },
    });
    expect(d.mode).toBe("warm_receipt_repair");
    if (d.mode !== "warm_receipt_repair") throw new Error("expected warm_receipt_repair");
    expect(d.reason).toBe("receipt_schema_only_gate_failure");
    for (const s of [
      "Missing required Markdown section: 改动说明",
      "changed_paths: Expected array, received string",
      "run-2",
      "#3",
    ]) {
      expect(d.promptDelta).toContain(s);
    }
    expect(d.promptDelta).not.toContain("/Users/me/.kiln/tasks/t-1/runs/001-implement");
    expect(d.promptDelta).toMatch(/严禁.*探索|勿.*重写/);
    expect(Buffer.byteLength(d.promptDelta, "utf8")).toBeLessThan(8_192);
  });

  it("selects warm_rework on healthy round 5 with targeted accept/review/probe/location delta (<8KB)", () => {
    const failedGate = makeGate({
      accept_exit_code: 1,
      probes_ok: false,
      probe_results: [
        {
          name: "probe-kitty.mjs",
          exit_code: 1,
          duration_ms: 410,
          timed_out: false,
          output: "FAIL: expected width=80 at src/tui/chart.ts:142, got 78",
        },
      ],
    });
    const failedAccept = AcceptVerificationReportSchema.parse({
      schema_version: 1,
      run_id: "run-acc-4",
      contract_version: 1,
      checked_at: "2026-12-08T10:20:00Z",
      entry_kind: "cli_binary",
      verdict: "fail",
      gate_ok: false,
      rejection_reasons: ["scenario_failed"],
      scenarios: [
        { name: "80-col TUI layout", status: "fail", note: "Wraps at src/tui/layout.ts:88" },
      ],
    });
    const d = decideImplementSessionMode({
      round: 5,
      hasWarmSession: true,
      contextPercent: 58,
      hasConsecutiveGateFailure: false,
      consecutiveAcceptFailures: 1,
      lastGate: failedGate,
      delta: {
        taskId: "t-105",
        runId: "run-5",
        contractVersion: 1,
        round: 5,
        parentRunId: "run-4",
        lastGate: failedGate,
        lastAcceptReport: failedAccept,
        reviewFindings: [
          {
            id: "rf-1",
            severity: "P1",
            title: "CJK cell width miscalculation",
            location: "src/tui/width.ts:53",
            detail: "Count full-width chars as 2 columns",
          },
        ],
        boardRefs: [
          {
            seq: 7,
            stage: "accept",
            status: "fail",
            summary: "80-col border wrap",
            refs: ["src/tui/layout.ts:88"],
          },
        ],
        locations: [{ path: "src/tui/chart.ts", line: 142, note: "clamp viewport width" }],
      },
    });
    expect(d.mode).toBe("warm_rework");
    if (d.mode !== "warm_rework") throw new Error("expected warm_rework");
    for (const needle of [
      "#7",
      "probe-kitty.mjs",
      "src/tui/chart.ts:142",
      "src/tui/width.ts:53",
      "src/tui/layout.ts:88",
      "80-col TUI layout",
      "CJK cell width miscalculation",
    ]) {
      expect(d.promptDelta).toContain(needle);
    }
    expect(Buffer.byteLength(d.promptDelta, "utf8")).toBeLessThan(8_192);
  });

  it("forces cold_fresh on high context, consecutive failures, missing session, reuse limit, or fallback round", () => {
    const delta = { taskId: "t-c", runId: "run-3", contractVersion: 1, round: 3 };
    const schemaGate = makeGate({
      schema_ok: false,
      accept_exit_code: -1,
      schema_errors: ["Missing required Markdown section: 改动说明"],
    });
    const base = {
      round: 3,
      hasWarmSession: true,
      contextPercent: 30,
      hasConsecutiveGateFailure: false,
      consecutiveAcceptFailures: 0,
      delta,
    };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ contextPercent: 75, lastGate: schemaGate }, "context_watermark_exceeded"],
      [{ hasConsecutiveGateFailure: true, lastGate: schemaGate }, "consecutive_gate_failure"],
      [{ consecutiveAcceptFailures: 2 }, "consecutive_accept_failures"],
      [{ hasWarmSession: false }, "no_warm_session_available"],
      [{ reuseCount: 10 }, "warm_reuse_limit_reached"],
      [
        { round: 8, contextPercent: null, delta: { ...delta, round: 8 } },
        "fallback_round_limit_reached",
      ],
      [{ warmSessionSupported: false }, "warm_session_unsupported"],
      [{ persistentContinuity: false }, "session_continuity_cold"],
    ];
    for (const [patch, reason] of cases) {
      expect(decideImplementSessionMode({ ...base, ...patch })).toEqual({
        mode: "cold_fresh",
        reason,
      });
    }
  });

  it("bounds delta and receipt repair strictly under 8KB UTF-8 even under 50KB+ noisy inputs", () => {
    const huge = "中文缺陷日志与堆栈细节_".repeat(3_000);
    const delta = buildWarmReworkDeltaMessage({
      taskId: "t-h",
      runId: "run-6",
      contractVersion: 2,
      round: 6,
      parentRunId: "run-5",
      boardRefs: ["#11 [accept/fail] overflow on wide table"],
      locations: ["packages/kernel/src/server/hot-rework-policy.ts:99"],
      lastGate: makeGate({
        accept_exit_code: 1,
        probes_ok: false,
        accept_output: huge,
        probe_results: [
          {
            name: "probe-huge.mjs",
            exit_code: 1,
            duration_ms: 500,
            timed_out: false,
            output: huge,
          },
        ],
      }),
      reviewFindings: Array.from({ length: 30 }, (_, i) => ({
        id: `rf-${i + 1}`,
        severity: "P1" as const,
        title: `缺陷 ${i + 1}: ${"重复冗长说明".repeat(40)}`,
        location: `src/mod-${i}.ts:${i + 10}`,
        detail: "详细复现步骤与堆栈信息".repeat(60),
      })),
      acceptFailureSummary: huge,
      reviewSummary: huge,
      gateFailureSummary: huge,
      decisionNotes: [huge],
    });
    expect(Buffer.byteLength(delta, "utf8")).toBeLessThan(8_192);
    expect(delta).toContain("run-6");
    expect(delta).toContain("#11");
    expect(delta).toContain("packages/kernel/src/server/hot-rework-policy.ts:99");
    expect(delta).toContain("probe-huge.mjs");

    const repair = buildReceiptSchemaRepairMessage({
      taskId: "t-h",
      runId: "run-7",
      contractVersion: 2,
      schemaErrors: Array.from({ length: 40 }, (_, i) => `field_${i}: ${"错误明细".repeat(50)}`),
    });
    expect(Buffer.byteLength(repair, "utf8")).toBeLessThan(4_097);
    expect(repair).toContain("run-7");
  });
});
