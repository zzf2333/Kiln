// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingDecision, PricingConfig, StageId } from "@kiln/protocol/web";
import type { BootstrapTask, TaskDetailResponse, TaskRunDetail } from "../api/types";
import { DetailActionAlertsBand } from "../components/detail/DetailActionAlertsBand";
import { DetailStageLedger } from "../components/detail/DetailStageLedger";
import { normalizeTaskRuns } from "../components/detail/detailHelpers";
import { deriveStageLedgerModel } from "../components/detail/stageLedgerModel";
import { KilnWebStore, StoreContext } from "../state/store";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const STAGES: StageId[] = ["intake", "plan", "implement", "verify", "review", "deliver"];
const NOW = Date.parse("2026-12-09T02:20:00.000Z");
const NOOP = () => {};
const NOOP_STEER = async () => true;

function makeRun(stage: StageId, dirName: string, receipt: string): TaskRunDetail {
  return {
    dirName,
    meta: {
      schema_version: 1,
      run_id: `r-${dirName}`,
      task_id: "t-parent-split",
      stage,
      round: 1,
      role: stage === "advise" ? "advisor" : "intake",
      contract_version: 1,
      backend_id: "agy",
      agent: "agy",
      model: "gemini-pro",
      session_ref: { backendId: "agy", sessionId: `s-${dirName}` },
      started_at: "2026-12-09T02:01:00.000Z",
    },
    handoff: null,
    receipt,
    gate: null,
    events: [],
    eventsCount: 0,
    status: "done",
  };
}

function makeParentDetail(opts?: {
  status?: TaskDetailResponse["state"]["status"];
  stage?: StageId;
  runs?: TaskRunDetail[];
  childIds?: string[];
  pendingDecision?: PendingDecision | null;
}): TaskDetailResponse {
  return {
    card: {
      schema_version: 1,
      id: "t-parent-split",
      title: "裂变父任务：设计系统升级",
      space: "kiln",
      priority: "P1",
      track: "L2",
      workspace_mode: "git_worktree",
      parent: null,
      depends_on: [],
      contract_version: 1,
      contract: {
        goal: "按波次实施子切片后统一验真审查",
        end: "全部切片合入父工作树且门禁全绿",
        accept_cmd: "pnpm test",
        accept_files_hash: "sha256:parent",
        scope: ["apps/web/src/**"],
        deliver: { mode: "merge_main", cmd: null },
        human_accept: false,
        external_actions: "ask",
      },
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 400_000 },
      created_at: "2026-12-09T02:00:00.000Z",
      updated_at: "2026-12-09T02:15:00.000Z",
    },
    state: {
      status: opts?.status ?? "queued",
      stage: opts?.stage ?? "verify",
      round: 1,
      activeRunId: null,
      priority: "P1",
      effectivePriority: "P1",
      track: "L2",
      contractVersion: 1,
      updatedAt: "2026-12-09T02:15:00.000Z",
    },
    brief: "# 父任务说明",
    plan: "# 拆解计划",
    decisions: "",
    pendingDecision: opts?.pendingDecision ?? null,
    ledgerProposals: [],
    stateEvents: [
      {
        type: "subtasks_spawned",
        at: "2026-12-09T02:03:00.000Z",
        run_id: "r-001-plan",
        contract_version: 1,
        child_task_ids: opts?.childIds ?? ["t-slice-1", "t-slice-2", "t-slice-3", "t-slice-4"],
        base_ref_sha: "abc1234",
        resume_stage: "verify",
        resume_step_index: 3,
      },
    ],
    usageTurns: [],
    usage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      byAgent: {},
      byModel: {},
    },
    runs: opts?.runs ?? [
      makeRun("plan", "001-plan", "---\nverdict: pass\nchosen_approach: 拆分为波次切片\n---\n完成"),
    ],
  };
}

function makeChild(
  overrides: Partial<BootstrapTask> & Pick<BootstrapTask, "id" | "title">,
): BootstrapTask {
  return {
    space: "kiln",
    parent_id: "t-parent-split",
    priority: "P1",
    effective_priority: "P1",
    track: "L2",
    workspace_mode: "git_worktree",
    status: "queued",
    stage: "implement",
    round: 1,
    active_run_id: null,
    contract_version: 1,
    depends_on: [],
    created_at: "2026-12-09T02:03:00.000Z",
    updated_at: "2026-12-09T02:10:00.000Z",
    tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    cost_usd: 0,
    ...overrides,
  };
}

function makeDecision(taskId: string, id = "dec-child-1"): PendingDecision {
  return {
    id,
    task_id: taskId,
    contract_version: 1,
    category: "gate_failure_escalation",
    reason: "gate_scope_violation",
    question: "子切片修改了范围外的共享样式文件，是否放行并扩展 scope？",
    created_at: "2026-12-09T02:12:00.000Z",
    options: [
      {
        id: "opt-resume",
        label: "允许扩展范围并继续验真",
        action: "resume",
        target_stage: "verify",
        recommended: true,
      },
      { id: "opt-cancel", label: "取消该子切片", action: "cancel", recommended: false },
    ],
  };
}

function deriveModel(
  detail: TaskDetailResponse,
  childTasks: BootstrapTask[],
  pricing: PricingConfig | null = null,
) {
  return deriveStageLedgerModel({
    detail,
    pipelineStages: STAGES,
    normalizedRuns: normalizeTaskRuns(detail, NOW),
    nowMs: NOW,
    pricing,
    rosterNames: {},
    childTasks,
  });
}

function renderAlerts(
  store: KilnWebStore,
  detail: TaskDetailResponse,
  waitingChildDecisions: Array<{ child: BootstrapTask; decision: PendingDecision | null }>,
  onOpenTask?: (taskId: string) => void,
) {
  return render(
    <StoreContext.Provider value={store}>
      <DetailActionAlertsBand
        detail={detail}
        pendingDecision={detail.pendingDecision}
        latestExternalEvent={undefined}
        showChecklistAboveDecision={false}
        steerOpen={false}
        onToggleSteer={NOOP}
        onCloseSteer={NOOP}
        waitingChildDecisions={waitingChildDecisions}
        onOpenTask={onOpenTask}
      />
    </StoreContext.Provider>,
  );
}

describe("detail-implement-slices-ledger", () => {
  it("derives serial wave slices, rolls up tokens/cost with pricing, updates 03 header, and auto-focuses implement", () => {
    const pricing: PricingConfig = {
      schema_version: 1,
      models: { "gpt-5.4": { in: 2, cached: 0.5, out: 10 } },
    };
    const model = deriveModel(
      makeParentDetail(),
      [
        makeChild({
          id: "t-slice-1",
          title: "落地 DESIGN.md 与颜色令牌",
          status: "done",
          stage: "deliver",
          agent: "pi",
          model: "claude-sonnet-4",
          tokens: {
            input_tokens: 10_000,
            cached_input_tokens: 4_000,
            output_tokens: 2_000,
            total_tokens: 12_000,
          },
          cost_usd: 0.25,
        }),
        makeChild({
          id: "t-slice-2",
          title: "实现数据模型与状态推导",
          status: "running",
          stage: "implement",
          agent: "codex",
          model: "gpt-5.4",
          depends_on: ["t-slice-1"],
          tokens: {
            input_tokens: 500_000,
            cached_input_tokens: 0,
            output_tokens: 100_000,
            total_tokens: 600_000,
          },
          tokens_by_model: {
            "gpt-5.4": {
              inputTokens: 500_000,
              cachedInputTokens: 0,
              outputTokens: 100_000,
              totalTokens: 600_000,
              costUsd: 0.1,
            },
          },
          cost_usd: 0.1,
        }),
        makeChild({ id: "t-slice-3", title: "接入组件视图层", depends_on: ["t-slice-2"] }),
        makeChild({ id: "t-slice-4", title: "补齐回归验证", depends_on: ["t-slice-3"] }),
      ],
      pricing,
    );

    const impl = model.groups.find((g) => g.stageId === "implement")!;
    expect(impl.subtaskSlices!.topologyMode).toBe("serial");
    expect(impl.subtaskSlices!.modeBadge).toBe("串行 4 波");
    expect(impl.subtaskSlices!.mechanismNote).toContain("按波次顺序合入父工作树后自动解锁下一波");
    expect(impl.subtaskSlices!.doneCount).toBe(1);
    expect(impl.subtaskSlices!.totalCount).toBe(4);
    expect(impl.subtaskSlices!.activeWaveNumber).toBe(2);
    expect(impl.subtaskSlices!.waves.map((w) => w.items[0]!.miniStepIndex)).toEqual([4, 1, 0, 0]);
    expect(impl.tone).toBe("live");
    expect(impl.statusText).toBe("实施 1/4");
    expect(impl.countText).toBe("4 切片 · 串行 4 波");
    expect(impl.totalTokensText).toBe("612.0k tok");
    expect(impl.totalCostText).toBe("$2.25");
    expect(impl.latestItem.agent).toBe("codex");
    expect(impl.latestItem.summary).toContain("W2 · t-slice-2 实现数据模型与状态推导");
    expect(impl.latestItem.summary).not.toContain("尚未进入该阶段");
    expect(model.defaultFocus.stageId).toBe("implement");
  });

  it("handles parallel, mixed, single topologies, blocked/done/paused states, and defers defaultFocus to later active stage", () => {
    const mixedModel = deriveModel(makeParentDetail({ childIds: ["t-m1", "t-m2", "t-m3"] }), [
      makeChild({ id: "t-m1", title: "并行路 A", status: "done", stage: "deliver", agent: "pi" }),
      makeChild({
        id: "t-m2",
        title: "并行路 B",
        status: "waiting",
        stage: "review",
        agent: "agy",
      }),
      makeChild({
        id: "t-m3",
        title: "汇流路 C",
        status: "queued",
        stage: "verify",
        depends_on: ["t-m1", "t-m2"],
      }),
    ]);
    const mixedImpl = mixedModel.groups.find((g) => g.stageId === "implement")!;
    expect(mixedImpl.subtaskSlices!.topologyMode).toBe("mixed");
    expect(mixedImpl.subtaskSlices!.modeBadge).toBe("混合 2 波 · 3 卡");
    expect(mixedImpl.tone).toBe("blocked");
    expect(mixedImpl.statusText).toBe("子切片待决");
    expect(mixedImpl.subtaskSlices!.waves[0]!.items.map((it) => it.miniStepIndex)).toEqual([4, 3]);
    expect(mixedImpl.subtaskSlices!.waves[1]!.items[0]!.miniStepIndex).toBe(2);
    expect(mixedModel.defaultFocus.stageId).toBe("implement");

    const parallelModel = deriveModel(
      makeParentDetail({ status: "running", stage: "verify", childIds: ["t-p1", "t-p2", "t-p3"] }),
      [
        makeChild({ id: "t-p1", title: "路 1", status: "done", stage: "deliver" }),
        makeChild({ id: "t-p2", title: "路 2", status: "done", stage: "deliver" }),
        makeChild({ id: "t-p3", title: "路 3", status: "done", stage: "deliver" }),
      ],
    );
    const parallelImpl = parallelModel.groups.find((g) => g.stageId === "implement")!;
    expect(parallelImpl.subtaskSlices!.topologyMode).toBe("parallel");
    expect(parallelImpl.subtaskSlices!.modeBadge).toBe("并行 3 路");
    expect(parallelImpl.tone).toBe("done");
    expect(parallelImpl.statusText).toBe("3/3 已合入");
    expect(parallelModel.defaultFocus.stageId).toBe("verify");

    const singleModel = deriveModel(makeParentDetail({ childIds: ["t-s1"] }), [
      makeChild({ id: "t-s1", title: "单切片", status: "paused", stage: "verify" }),
    ]);
    const singleImpl = singleModel.groups.find((g) => g.stageId === "implement")!;
    expect(singleImpl.subtaskSlices!.topologyMode).toBe("single");
    expect(singleImpl.tone).toBe("blocked");
    expect(singleImpl.statusText).toBe("已暂停");
  });

  it("renders slice console, hides empty synthetic placeholder, keeps anti-conflict button names, and preserves parent advise runs", () => {
    const detail = makeParentDetail({ childIds: ["t-child-1", "t-child-2", "t-child-3"] });
    const childTasks = [
      makeChild({
        id: "t-child-1",
        title: "并行切片一：重构样式令牌",
        status: "running",
        stage: "implement",
        agent: "pi",
        model: "claude-sonnet-4",
        summary: "正在替换 detail-stage-ledger.css",
        tokens: {
          input_tokens: 15_000,
          cached_input_tokens: 5_000,
          output_tokens: 3_000,
          total_tokens: 18_000,
        },
        cost_usd: 0.31,
      }),
      makeChild({
        id: "t-child-2",
        title: "并行切片二：补齐交互状态机",
        status: "waiting",
        stage: "verify",
        agent: "codex",
        model: "gpt-5.4",
        waiting_reason: "门禁检测到范围外文件修改",
        tokens: {
          input_tokens: 8_000,
          cached_input_tokens: 2_000,
          output_tokens: 1_200,
          total_tokens: 9_200,
        },
        cost_usd: 0.14,
      }),
      makeChild({
        id: "t-child-3",
        title: "汇流切片三：总集成测试",
        stage: "verify",
        depends_on: ["t-child-1", "t-child-2"],
      }),
    ];

    const model = deriveModel(detail, childTasks);
    const onOpenTask = vi.fn();
    function Harness() {
      const [openStageId, setOpenStageId] = useState<StageId | null>(model.defaultFocus.stageId);
      return (
        <DetailStageLedger
          taskId={detail.card.id}
          model={model}
          runsCount={detail.runs.length}
          openStageId={openStageId}
          activeItemByStage={{}}
          authMode="local"
          ratesByTask={{ "t-child-1": 142, "t-child-2": 99, "t-child-3": 55 }}
          onOpenTask={onOpenTask}
          onToggleStage={(sid) => setOpenStageId((cur) => (cur === sid ? null : sid))}
          onToggleCollapseAll={() => setOpenStageId((cur) => (cur ? null : "implement"))}
          onSelectItem={NOOP}
          onJumpToItem={NOOP}
          onOpenRunTui={NOOP}
          onQuickSteer={NOOP_STEER}
          onOpenCustomLightbox={NOOP}
        />
      );
    }

    const { container } = render(<Harness />);
    const implRow = container.querySelector('.stage-row[data-stage-id="implement"]')!;
    expect(implRow.getAttribute("data-open")).toBe("true");
    expect(implRow.querySelector(".tele-strip")).toBeTruthy();
    expect(implRow.querySelector(".goal-band")).toBeTruthy();
    expect(implRow.textContent).toContain("主导 Agent / 模式");
    expect(implRow.textContent).toContain("本轮目标");
    expect(implRow.textContent).not.toContain("内核步");
    expect(implRow.textContent).not.toContain("尚未进入该阶段");
    expect(implRow.textContent).not.toContain("0 个改动文件");

    const outputSection = screen.getByLabelText("实施切片产出");
    expect(outputSection.getAttribute("data-subtask-slices-console")).toBe("true");
    const waveSubheads = outputSection.querySelectorAll(".slice-wave-subhead");
    expect(waveSubheads.length).toBe(1);
    expect(waveSubheads[0]!.textContent).toContain("并行 x2 并发");
    expect(screen.getByText("实时 142 tok/s")).toBeTruthy();
    expect(screen.getByText("等 W1 (t-child-1, t-child-2) 合入")).toBeTruthy();
    expect(screen.getAllByText("无前置依赖").length).toBe(1);

    const waitingSliceRow = container.querySelector('.slice-item[data-slice-id="t-child-2"]')!;
    expect(waitingSliceRow.textContent).not.toContain("99 tok/s");
    const queuedSliceRow = container.querySelector('.slice-item[data-slice-id="t-child-3"]')!;
    expect(queuedSliceRow.textContent).not.toContain("55 tok/s");

    expect(screen.queryByRole("button", { name: "t-child-1" })).toBeNull();
    expect(screen.queryByRole("button", { name: "t-child-2" })).toBeNull();

    const viewBtn = screen.getByRole("button", { name: "查看子卡 t-child-1 详情" });
    expect(viewBtn.textContent).toContain("详情");
    fireEvent.click(viewBtn);
    expect(onOpenTask).toHaveBeenCalledWith("t-child-1");

    const decideBtn = screen.getByRole("button", { name: "处理子卡 t-child-2 裁决" });
    expect(decideBtn.textContent).toContain("裁决");
    fireEvent.click(decideBtn);
    expect(onOpenTask).toHaveBeenCalledWith("t-child-2");

    const teleActionBtn = implRow.querySelector(".tele-tui-cell button") as HTMLButtonElement;
    expect(teleActionBtn.textContent).toBe("处理待决切片");
    fireEvent.click(teleActionBtn);
    expect(onOpenTask).toHaveBeenCalledWith("t-child-2");

    cleanup();
    const detailAdv = makeParentDetail({
      childIds: ["t-child-1"],
      runs: [
        ...detail.runs,
        makeRun(
          "advise",
          "002-advise",
          "---\ndecision_kind: split_orchestration\nchosen_approach: 拆分独立切片\nrequires_human_approval: false\n---\n### 实证根因\n跨多模块。",
        ),
      ],
    });
    const modelAdv = deriveModel(detailAdv, [childTasks[0]!]);
    expect(modelAdv.groups.find((g) => g.stageId === "implement")!.countText).toContain("+ 1 顾问");
    render(
      <DetailStageLedger
        taskId={detailAdv.card.id}
        model={modelAdv}
        runsCount={detailAdv.runs.length}
        openStageId="implement"
        activeItemByStage={{}}
        authMode="local"
        onOpenTask={onOpenTask}
        onToggleStage={NOOP}
        onToggleCollapseAll={NOOP}
        onSelectItem={NOOP}
        onJumpToItem={NOOP}
        onOpenRunTui={NOOP}
        onQuickSteer={NOOP_STEER}
        onOpenCustomLightbox={NOOP}
      />,
    );
    expect(screen.getByLabelText("实施切片产出")).toBeTruthy();
    expect(screen.getByLabelText("技术顾问救援裁决")).toBeTruthy();
  });

  it("renders waiting child DecisionBox in parent DetailActionAlertsBand and submits directly to child task", async () => {
    const waitingChild = makeChild({
      id: "t-child-wait",
      title: "修改共享样式组件",
      status: "waiting",
      stage: "verify",
      waiting_reason: "gate_scope_violation",
    });
    const store = new KilnWebStore();
    const submitSpy = vi.spyOn(store, "submitDecision").mockResolvedValue(true);
    const openResolveSpy = vi.spyOn(store, "openResolve").mockImplementation(NOOP);
    const onOpenTask = vi.fn();

    renderAlerts(
      store,
      makeParentDetail({ status: "queued", stage: "verify" }),
      [{ child: waitingChild, decision: makeDecision(waitingChild.id, "dec-wait-1") }],
      onOpenTask,
    );

    expect(screen.getByText("子切片待决")).toBeTruthy();
    expect(screen.getByText("t-child-wait")).toBeTruthy();
    expect(screen.getByText("修改共享样式组件")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "查看子切片详情" }));
    expect(onOpenTask).toHaveBeenCalledWith("t-child-wait");

    fireEvent.click(screen.getByRole("button", { name: "开对话讨论" }));
    expect(openResolveSpy).toHaveBeenCalledWith("t-child-wait");

    fireEvent.click(screen.getByRole("button", { name: "确认执行" }));
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        "t-child-wait",
        expect.objectContaining({
          decision_id: "dec-wait-1",
          option_id: "opt-resume",
          action: "resume",
        }),
      );
    });
  });

  it("handles null child decision fallback and hides child waiting stack when parent itself is waiting", () => {
    const store = new KilnWebStore();
    const openTaskSpy = vi.spyOn(store, "openTask").mockImplementation(NOOP);
    const waitingChild = makeChild({
      id: "t-child-null-dec",
      title: "待拉取裁决的子切片",
      status: "waiting",
      stage: "implement",
      waiting_reason: "预算接近上限",
    });

    renderAlerts(store, makeParentDetail({ status: "queued", stage: "verify" }), [
      { child: waitingChild, decision: null },
    ]);
    expect(screen.getByText(/子切片阻塞原因：预算接近上限/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看子切片详情" }));
    expect(openTaskSpy).toHaveBeenCalledWith("t-child-null-dec");

    cleanup();
    const parentDecision = makeDecision("t-parent-split", "dec-parent-1");
    renderAlerts(
      store,
      makeParentDetail({ status: "waiting", stage: "verify", pendingDecision: parentDecision }),
      [{ child: waitingChild, decision: makeDecision(waitingChild.id) }],
    );
    expect(screen.queryByText("子切片待决")).toBeNull();
    expect(screen.getByText("需要你决定")).toBeTruthy();
  });
});
