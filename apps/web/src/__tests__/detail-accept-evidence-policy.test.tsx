// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskDetailResponse } from "../api/types";
import { DetailAcceptBarSection } from "../components/detail/DetailAcceptBarSection";
import { DetailRunArtifactsSection } from "../components/detail/DetailRunArtifactsSection";
import { normalizeTaskRuns } from "../components/detail/detailHelpers";

function makeDetail(
  evidencePolicy: NonNullable<
    TaskDetailResponse["runs"][number]["acceptReport"]
  >["evidence_policy"],
  validImages: boolean,
): TaskDetailResponse {
  const card = {
    schema_version: 1 as const,
    id: "t-vis-1",
    title: "TUI Quant Visual Test",
    space: "local",
    priority: "P1" as const,
    track: "L2" as const,
    workspace_mode: "git_worktree" as const,
    parent: null,
    depends_on: [],
    contract_version: 1,
    contract: {
      goal: "Render chart cleanly",
      end: "Visual screenshot verified",
      accept_cmd: "pnpm test",
      accept_files_hash: `sha256:${"a".repeat(64)}`,
      scope: ["src/**"],
      deliver: { mode: "merge_main" as const, cmd: null },
      human_accept: false,
      external_actions: "ask" as const,
    },
    limits: {
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 1,
      max_tokens: 150_000,
    },
    created_at: "2026-12-05T12:00:00Z",
    updated_at: "2026-12-05T12:00:00Z",
  };

  return {
    card,
    state: {
      status: "running",
      stage: "accept",
      round: 1,
      activeRunId: "run-acc-vis",
      priority: "P1",
      effectivePriority: "P1",
      track: "L2",
      contractVersion: 1,
      updatedAt: "2026-12-05T12:05:00Z",
    },
    brief: "",
    decisions: "",
    pendingDecision: null,
    ledgerProposals: [],
    runs: [
      {
        dirName: "002-accept",
        meta: {
          schema_version: 1,
          run_id: "run-acc-vis",
          task_id: "t-vis-1",
          stage: "accept",
          round: 1,
          role: "verifier",
          contract_version: 1,
          backend_id: "fake",
          agent: "claude",
          model: "claude-sonnet-4-6",
          session_ref: { backendId: "fake", sessionId: "s-acc" },
          started_at: "2026-12-05T12:01:00Z",
        },
        handoff: null,
        receipt: null,
        startedAt: "2026-12-05T12:01:00Z",
        gate: null,
        acceptReport: {
          schema_version: 1,
          run_id: "run-acc-vis",
          contract_version: 1,
          checked_at: "2026-12-05T12:02:00Z",
          entry_kind: "none",
          entry_mode: "cli",
          evidence_policy: evidencePolicy,
          verdict: validImages ? "pass" : "blocked",
          gate_ok: validImages,
          rejection_reasons: validImages ? [] : ["missing_visual_evidence"],
          services: [],
          traffic: {
            observed: false,
            total_requests: 0,
            unique_paths: [],
            error_responses: [],
          },
          evidence_files: validImages
            ? [
                {
                  rel_path: "evidence/quant-kitty.png",
                  kind: "image",
                  size_bytes: 20480,
                  mime_type: "image/png",
                  valid: true,
                },
              ]
            : [],
          scenarios: [{ name: "Quant screen", status: "pass" }],
        },
        events: [],
        eventsCount: 0,
      },
    ],
    usageTurns: [],
    usage: {
      totalTokens: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      byAgent: {},
      byModel: {},
    },
  };
}

afterEach(() => {
  cleanup();
});

describe("DetailAcceptBarSection visual evidence policy badge", () => {
  it("shows tui_or_render policy badge, missing visual warning, and image thumbnail", () => {
    const { container, rerender } = render(
      <DetailAcceptBarSection
        detail={makeDetail({ kind: "visual", min_images: 2, source: "tui_or_render" }, false)}
        normalizedRuns={[]}
        pipelineStages={["implement", "verify", "accept", "review", "deliver"]}
        authMode="local"
        alignHeadline="Test"
        antiDriftGates={[]}
        reviewSkippedByFastForward={false}
        acceptSkippedByFastForward={false}
        onOpenBriefModal={vi.fn()}
        onOpenCustomLightbox={vi.fn()}
      />,
    );

    expect(
      container.querySelector('[data-accept-evidence-policy="visual"]')?.textContent,
    ).toContain("TUI/渲染 ≥2图");
    expect(container.querySelector('[data-accept-missing-visual="true"]')).not.toBeNull();

    rerender(
      <DetailAcceptBarSection
        detail={makeDetail({ kind: "visual", min_images: 2, source: "tui_or_render" }, true)}
        normalizedRuns={[]}
        pipelineStages={["implement", "verify", "accept", "review", "deliver"]}
        authMode="local"
        alignHeadline="Test"
        antiDriftGates={[]}
        reviewSkippedByFastForward={false}
        acceptSkippedByFastForward={false}
        onOpenBriefModal={vi.fn()}
        onOpenCustomLightbox={vi.fn()}
      />,
    );

    const partialWarn = container.querySelector('[data-accept-missing-visual="true"]');
    expect(partialWarn).not.toBeNull();
    expect(partialWarn?.textContent).toContain("已校验 1 / 要求至少 2 张");

    rerender(
      <DetailAcceptBarSection
        detail={makeDetail({ kind: "visual", min_images: 1, source: "tui_or_render" }, true)}
        normalizedRuns={[]}
        pipelineStages={["implement", "verify", "accept", "review", "deliver"]}
        authMode="local"
        alignHeadline="Test"
        antiDriftGates={[]}
        reviewSkippedByFastForward={false}
        acceptSkippedByFastForward={false}
        onOpenBriefModal={vi.fn()}
        onOpenCustomLightbox={vi.fn()}
      />,
    );

    expect(container.querySelector('[data-accept-missing-visual="true"]')).toBeNull();
    expect(screen.getByAltText("evidence/quant-kitty.png")).toBeTruthy();
  });

  it("displays frozen probe failure label when gate.probes_ok is false despite accept_exit_code 0", () => {
    const detail = makeDetail({ kind: "none" }, true);
    const run = detail.runs[0]!;
    const { acceptReport: _unused, ...runWithoutAccept } = run;
    detail.runs[0] = {
      ...runWithoutAccept,
      meta: run.meta
        ? {
            ...run.meta,
            stage: "implement",
            role: "worker",
          }
        : null,
      gate: {
        schema_version: 1,
        run_id: "run-gate-probe-fail",
        contract_version: 1,
        schema_ok: true,
        scope_ok: true,
        artifacts_ok: true,
        out_of_scope_paths: [],
        frozen_files_changed: [],
        accept_exit_code: 0,
        accept_duration_ms: 120,
        accept_cmd: "pnpm test",
        probes_ok: false,
        probe_results: [
          {
            name: "repro-deadbeef.mjs",
            exit_code: 1,
            duration_ms: 35,
            timed_out: false,
            output: "assertion failed",
          },
        ],
        escalated_to_l2: false,
        checked_at: "2026-12-05T12:03:00Z",
      },
    };
    render(
      <DetailAcceptBarSection
        detail={detail}
        normalizedRuns={[]}
        pipelineStages={["implement", "verify", "accept", "review", "deliver"]}
        authMode="local"
        alignHeadline="Test"
        antiDriftGates={[]}
        reviewSkippedByFastForward={false}
        acceptSkippedByFastForward={false}
        onOpenBriefModal={vi.fn()}
        onOpenCustomLightbox={vi.fn()}
      />,
    );

    expect(screen.getByText(/冻结探针未通过/)).toBeTruthy();
  });

  it("renders contract invariant failures in both accept matrix and GATE.yaml artifacts fold", () => {
    const detail = makeDetail({ kind: "none" }, true);
    const run = detail.runs[0]!;
    const { acceptReport: _unused, ...runWithoutAccept } = run;
    detail.runs[0] = {
      ...runWithoutAccept,
      meta: run.meta ? { ...run.meta, stage: "implement", role: "worker" } : null,
      gate: {
        schema_version: 1,
        run_id: "run-gate-inv-fail",
        contract_version: 1,
        schema_ok: true,
        scope_ok: true,
        artifacts_ok: true,
        out_of_scope_paths: [],
        frozen_files_changed: [],
        accept_exit_code: 0,
        accept_duration_ms: 85,
        accept_cmd: "pnpm test",
        invariants_ok: false,
        invariant_failures: ["src 净增行数 (+8) 超过契约上限 invariants.max_src_net_loc_delta (3)"],
        escalated_to_l2: false,
        checked_at: "2026-12-05T12:04:00Z",
      },
    };
    const normalizedRuns = normalizeTaskRuns(detail, Date.now());
    const { container } = render(
      <div>
        <DetailAcceptBarSection
          detail={detail}
          normalizedRuns={normalizedRuns}
          pipelineStages={["implement", "verify", "accept", "review", "deliver"]}
          authMode="local"
          alignHeadline="Test"
          antiDriftGates={[]}
          reviewSkippedByFastForward={false}
          acceptSkippedByFastForward={false}
          onOpenBriefModal={vi.fn()}
          onOpenCustomLightbox={vi.fn()}
        />
        <DetailRunArtifactsSection
          detail={detail}
          normalizedRuns={normalizedRuns}
          selectedIdx={0}
          selectedRun={normalizedRuns[0]!}
          nowMs={Date.now()}
          isRemote={false}
          rosterNames={{}}
          showHandoff={false}
          showRawEvents={false}
          onToggleRawEvents={vi.fn()}
          onSelectRun={vi.fn()}
          onOpenRunTui={vi.fn()}
        />
      </div>,
    );

    expect(screen.getByText(/契约不变量未通过/)).toBeTruthy();
    expect(screen.getByText(/1 项违例/)).toBeTruthy();
    expect(container.querySelector('[data-gate-invariants="failed"]')?.textContent).toContain(
      "src 净增行数 (+8)",
    );
  });
});
