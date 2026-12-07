// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { buildWorkflowPreset, type ChecklistItem } from "@kiln/protocol/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskDetailResponse } from "../api/types";
import { ReviewChecklistPanel } from "../components/ReviewChecklistPanel";
import { DetailAcceptBarSection } from "../components/detail/DetailAcceptBarSection";
import { DetailPrFeedbackSection } from "../components/detail/DetailPrFeedbackSection";
import { DetailRetroBudgetSection } from "../components/detail/DetailRetroBudgetSection";
import { DetailTaskDocsSection } from "../components/detail/DetailTaskDocsSection";
import { KilnWebStore, StoreContext } from "../state/store";

function makeBaseDetail(overrides: Partial<TaskDetailResponse> = {}): TaskDetailResponse {
  const now = "2026-12-07T08:00:00.000Z";
  return {
    card: {
      schema_version: 1,
      id: "t-v7-rest",
      title: "详情页其余区块 V7 视觉统一",
      space: "kiln",
      priority: "P1",
      track: "L2",
      workspace_mode: "git_worktree",
      parent: null,
      depends_on: [],
      workflow: buildWorkflowPreset("standard_dev", { includeResearch: true, includePlan: true }),
      contract_version: 2,
      contract: {
        goal: "统一详情页其余区块为精密台账风格",
        end: "真实验收与审查全绿",
        accept_cmd: "pnpm test",
        accept_files_hash: "sha256:v7",
        scope: ["apps/web/src/**"],
        non_goals: ["不修改内核代码"],
        deliver: { mode: "manual", cmd: null },
        human_accept: true,
        external_actions: "ask",
      },
      limits: {
        retries_per_stage: 2,
        review_rounds: 3,
        advisor_calls: 1,
        max_tokens: 500_000,
        max_cost_usd: 15,
      },
      created_at: now,
      updated_at: now,
    },
    state: {
      status: "done",
      stage: "deliver",
      round: 1,
      activeRunId: null,
      priority: "P1",
      effectivePriority: "P1",
      track: "L2",
      contractVersion: 2,
      updatedAt: now,
    },
    brief: "# BRIEF\n立项契约说明",
    research: "## RESEARCH\n调研结果",
    plan: "## PLAN\n实施规划",
    decisions: "[decided] 采用统一精密台账框",
    pendingDecision: null,
    ledgerProposals: [{ id: "lp-1", role: "reviewer", rule: "保留 V7 去嵌套外框" } as never],
    stateEvents: [{ type: "queued", at: now }],
    activeAcceptEnv: {
      entryKind: "http_server",
      services: [
        { name: "web-preview", port: 4312, status: "ready", url: "http://127.0.0.1:4312" },
      ],
      traffic: { observed: true, total_requests: 12, unique_paths: ["/"], error_responses: [] },
    },
    runs: [
      {
        dirName: "001-accept",
        status: "done",
        startedAt: now,
        meta: {
          schema_version: 1,
          run_id: "run-v7-accept",
          task_id: "t-v7-rest",
          stage: "accept",
          round: 1,
          role: "verifier",
          contract_version: 2,
          backend_id: "pi_rpc",
          agent: "pi",
          model: "gemini-pro",
          session_ref: { backendId: "pi_rpc", sessionId: "s-v7-1" },
          started_at: now,
        },
        handoff: null,
        receipt: "## 验收通过",
        gate: {
          schema_version: 1,
          run_id: "run-v7-accept",
          contract_version: 2,
          schema_ok: true,
          scope_ok: true,
          artifacts_ok: true,
          probes_ok: true,
          invariants_ok: true,
          out_of_scope_paths: [],
          frozen_files_changed: [],
          escalated_to_l2: false,
          accept_cmd: "pnpm test",
          accept_exit_code: 0,
          accept_duration_ms: 420,
          accept_output: "",
          checked_at: now,
        },
        acceptReport: {
          schema_version: 1,
          run_id: "run-v7-accept",
          contract_version: 2,
          entry_kind: "http_server",
          entry_mode: "browser",
          verdict: "pass",
          gate_ok: true,
          checked_at: now,
          services: [{ name: "web-preview", port: 4312, status: "ready" }],
          traffic: { observed: true, total_requests: 8, unique_paths: ["/"], error_responses: [] },
          scenarios: [{ name: "主流程黑盒检查", status: "pass", note: "渲染正常" }],
          evidence_policy: { kind: "visual", source: "browser", min_images: 1 },
          evidence_files: [
            {
              rel_path: "evidence/detail-dark.png",
              kind: "image",
              mime_type: "image/png",
              size_bytes: 2048,
              valid: true,
            },
          ],
          rejection_reasons: [],
        },
        events: [],
        eventsCount: 0,
      },
    ],
    usageTurns: [],
    usage: {
      inputTokens: 12_000,
      cachedInputTokens: 6_000,
      cacheWriteTokens: 1_500,
      outputTokens: 3_000,
      totalTokens: 15_000,
      costUsd: 2.35,
      byAgent: {},
      byModel: {},
    },
    budget: {
      scope: "card",
      spent_usd: 2.35,
      limit_usd: 15,
      ratio: 2.35 / 15,
      level: "ok",
    },
    retro: {
      markdown: "# RETRO\n详细复盘说明",
      report: {
        schema_version: 1,
        task_id: "t-v7-rest",
        mode: "deterministic",
        high_signal: true,
        summary: "首轮直接过门禁，未发生返工与越界。",
        signals: ["0 返工", "缓存命中高"],
        metrics: {
          total_runs: 1,
          rework_rounds: 0,
          escalations_count: 0,
          accept_failures: 0,
          total_cost_usd: 2.35,
        },
        attributions: [
          {
            category: "recon_plan",
            earliest_preventable_stage: "plan",
            summary: "契约范围边界清晰，一次收敛。",
            evidence: "PLAN.md#L12",
          },
        ],
      },
    } as TaskDetailResponse["retro"],
    ...overrides,
  };
}

describe("Detail V7 remaining sections harmonization", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("collapses archived/all-passed ReviewChecklistPanel into v7-checklist-fold by default while keeping blocking waiting defects expanded", () => {
    const passItems: ChecklistItem[] = [
      { id: "ac-1", run_dir: "001-accept", source: "accept", severity: "pass", title: "首屏渲染" },
    ];
    const { container, rerender } = render(
      <ReviewChecklistPanel
        taskId="t-done"
        taskStatus="done"
        taskStage="deliver"
        items={passItems}
        onResolved={() => {}}
      />,
    );

    const fold = container.querySelector("details.v7-checklist-fold") as HTMLDetailsElement | null;
    expect(fold).not.toBeNull();
    expect(fold?.open).toBe(false);

    fireEvent.click(fold!.querySelector("summary")!);
    expect(fold?.open).toBe(true);
    expect(screen.getByText("首屏渲染")).toBeTruthy();

    const defectItems: ChecklistItem[] = [
      {
        id: "rv-1",
        run_dir: "002-review",
        source: "review",
        severity: "P1",
        title: "缺少错误提示",
      },
    ];
    rerender(
      <ReviewChecklistPanel
        taskId="t-waiting"
        taskStatus="waiting"
        taskStage="review"
        items={defectItems}
        onResolved={() => {}}
      />,
    );

    expect(container.querySelector("details.v7-checklist-fold")).toBeNull();
    expect(screen.getByRole("group", { name: "处理条目 缺少错误提示" })).toBeTruthy();
  });

  it("groups governance bar, tri-matrix, live services, and visual evidence inside .v7-gov-frame", () => {
    const detail = makeBaseDetail();
    const { container } = render(
      <DetailAcceptBarSection
        detail={detail}
        normalizedRuns={[]}
        pipelineStages={["intake", "plan", "implement", "review", "accept", "deliver"]}
        authMode="local"
        alignHeadline="范围零越界 · 契约锁定 v2"
        antiDriftGates={[
          { label: "范围门禁", text: "0 越界", tone: "ok" },
          { label: "冻结测试", text: "SHA256 一致", tone: "ok" },
        ]}
        reviewSkippedByFastForward={false}
        acceptSkippedByFastForward={false}
        onOpenBriefModal={() => {}}
        onOpenCustomLightbox={() => {}}
      />,
    );

    const govFrame = container.querySelector(".v7-gov-frame");
    expect(govFrame).not.toBeNull();
    expect(within(govFrame as HTMLElement).getByLabelText("防跑偏门禁状态")).toBeTruthy();
    expect(govFrame?.querySelector('[data-accept-matrix="true"]')).not.toBeNull();
    expect(within(govFrame as HTMLElement).getByLabelText("被测服务状态")).toBeTruthy();
    const evidence = within(govFrame as HTMLElement).getByLabelText("真实验收证据");
    expect(evidence.querySelectorAll(".accept-thumb-btn")).toHaveLength(1);
    expect(evidence.textContent).toContain("通过 · 主流程黑盒检查");
  });

  it("wraps leadingFold and all archive folds inside .v7-archive-frame", () => {
    const detail = makeBaseDetail();
    const { container } = render(
      <DetailTaskDocsSection
        detail={detail}
        hasAnyRuns={true}
        onOpenAttachment={() => {}}
        leadingFold={
          <details className="ledger-doc-fold" data-doc-fold="session-overview">
            <summary className="ledger-doc-summary">Agent · Session 执行总览（1）</summary>
            <div>session body</div>
          </details>
        }
      />,
    );

    const archiveFrame = container.querySelector(".v7-archive-frame");
    expect(archiveFrame).not.toBeNull();
    expect(archiveFrame?.querySelector('[data-doc-fold="session-overview"]')).not.toBeNull();
    expect(archiveFrame?.querySelector('[data-doc-fold="brief"]')).not.toBeNull();
    expect(archiveFrame?.querySelector('[data-doc-fold="research"]')).not.toBeNull();
    expect(archiveFrame?.querySelector('[data-doc-fold="plan"]')).not.toBeNull();
    expect(archiveFrame?.querySelector('[data-doc-fold="contract"]')).not.toBeNull();
    expect(archiveFrame?.querySelector('[data-doc-fold="events-log"]')).not.toBeNull();
    expect(archiveFrame?.querySelector('[data-doc-fold="ledger-proposals"]')).not.toBeNull();
  });

  it("renders unified resource telemetry, retro metrics/markdown toggle, and PR feedback data-has-body states", async () => {
    const detail = makeBaseDetail();
    const store = new KilnWebStore();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          feedback: {
            repo: "owner/repo",
            number: 42,
            state: "OPEN",
            title: "feat: unify detail v7",
            url: "https://github.com/owner/repo/pull/42",
            head_branch: "feat/v7",
            base_branch: "main",
            mergeable: "MERGEABLE",
            checks: [{ name: "pnpm test", status: "COMPLETED", conclusion: "SUCCESS" }],
            comments: [],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const { container } = render(
      <StoreContext.Provider value={store}>
        <DetailRetroBudgetSection
          detail={detail}
          store={store}
          runsCount={1}
          returnedCount={0}
          taskCostUsd={2.35}
          taskSavedUsd={1.2}
          contextWindowInfo={{
            usedTokens: 15_000,
            contextWindowTokens: 100_000,
            percent: 15,
            at: "2026-12-07T08:00:00.000Z",
          }}
        />
      </StoreContext.Provider>,
    );

    expect(container.querySelector(".ledger-meters-grid")).not.toBeNull();
    expect(screen.getByLabelText("上下文窗口水位").textContent).toContain("15%");
    expect(screen.getByLabelText("单卡 USD 预算").textContent).toContain("$2.35");

    const retroPanel = screen.getByLabelText("任务复盘（RETRO）");
    expect(retroPanel.textContent).toContain("契约范围边界清晰，一次收敛。");
    fireEvent.click(within(retroPanel).getByRole("button", { name: "展开 RETRO.md 全文" }));
    expect(retroPanel.querySelector(".v7-retro-md-sheet")).not.toBeNull();

    const prPanel = screen.getByLabelText("GitHub PR 与 CI 反馈");
    expect(prPanel.getAttribute("data-has-body")).toBe("false");
    fireEvent.click(within(prPanel).getByRole("button", { name: "检查 PR 状态与评论" }));

    await waitFor(() => {
      expect(prPanel.getAttribute("data-has-body")).toBe("true");
    });
    expect(within(prPanel).getByText("pnpm test")).toBeTruthy();

    // Standalone PR component smoke check
    cleanup();
    const { container: prOnly } = render(
      <StoreContext.Provider value={store}>
        <DetailPrFeedbackSection detail={detail} store={store} />
      </StoreContext.Provider>,
    );
    expect(prOnly.querySelector('[aria-label="GitHub PR 与 CI 反馈"]')).not.toBeNull();
  });
});
