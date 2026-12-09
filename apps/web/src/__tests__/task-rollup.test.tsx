// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultWorkflowTemplates,
  type MergeQueueEntry,
  type PendingDecision,
} from "@kiln/protocol/web";
import type { BootstrapResponse, BootstrapTask } from "../api/types";
import { App } from "../app";
import { CommandPalette } from "../components/CommandPalette";
import { Sidebar } from "../components/Sidebar";
import { Statusbar } from "../components/Statusbar";
import { KilnWebStore, StoreContext } from "../state/store";
import {
  collectWaitingTasks,
  computeParentRollup,
  describeQueuedRequirement,
  describeRunningRequirement,
  isInternalChildTask,
  partitionBoardRequirements,
  resolveMergeQueueTarget,
  rollupTopLevelTasks,
} from "../state/task-rollup";
import { BoardView } from "../views/BoardView";
import { InboxView } from "../views/InboxView";
import { UsageView } from "../views/UsageView";

class MockEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const tok = (input: number, cached: number, out: number) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_tokens: 0,
  output_tokens: out,
  reasoning_tokens: 0,
  total_tokens: input + out,
});

const mkTask = (id: string, extra: Partial<BootstrapTask> = {}): BootstrapTask => {
  const now = new Date().toISOString();
  return {
    id,
    space: "kiln",
    parent_id: null,
    title: `任务 ${id}`,
    priority: "P2",
    effective_priority: extra.priority ?? "P2",
    track: "L2",
    workspace_mode: "git_worktree",
    status: "queued",
    stage: "implement",
    round: 1,
    active_run_id: null,
    contract_version: 1,
    depends_on: [],
    created_at: now,
    updated_at: now,
    tokens: tok(0, 0, 0),
    cost_usd: 0,
    ...extra,
  };
};

const mkDec = (
  id: string,
  taskId: string,
  question: string,
  optId = "opt-1",
  label = "继续",
): PendingDecision => ({
  id,
  task_id: taskId,
  contract_version: 1,
  reason: "scope_change",
  category: "product_commitment",
  question,
  options: [{ id: optId, label, action: "resume", recommended: true }],
  created_at: new Date().toISOString(),
});

const mkBoot = (extra: Partial<BootstrapResponse> = {}): BootstrapResponse => ({
  version: "0.0.11",
  tasks: [],
  pendingDecisions: [],
  drafts: [],
  spaces: {
    kiln: {
      schema_version: 1,
      id: "kiln",
      name: "Kiln",
      repo_path: "/tmp/kiln",
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    },
  },
  limits: {
    schema_version: 1,
    max_concurrent_slots: 5,
    p0_extra_slot: true,
    max_waiting_wip: 5,
    retries_per_stage: 2,
    review_rounds: 2,
    advisor_calls: 1,
    max_card_tokens: 250_000,
  },
  pricing: {
    schema_version: 1,
    models: {
      "gpt-5": { in: 2, cached: 0.2, out: 10 },
      "claude-sonnet": { in: 3, cached: 0.3, out: 15 },
    },
  },
  usage: {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    byAgent: {},
    byModel: {},
  },
  runningCount: 0,
  mergeQueue: [],
  providers: [],
  agents: [],
  settings: {
    limits: null,
    pricing: null,
    workflows: {
      schema_version: 1,
      default_template_id: "standard_dev",
      heterogeneous_review: false,
      default_autonomy: "cruise",
      stage_bindings: {},
      stage_fallbacks: {},
      allow_full_access_fallback: {},
      verifier_capabilities: ["cli"],
      deliver_mode: "kernel",
      templates: createDefaultWorkflowTemplates(),
    },
  },
  ...extra,
});

async function mountStore(boot: BootstrapResponse): Promise<KilnWebStore> {
  vi.stubGlobal("EventSource", MockEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : "";
      if (url === "/api/auth/status")
        return json({ ok: true, mode: "local", authenticated: true, device: null });
      if (url === "/api/bootstrap") return json(boot);
      return json({ ok: true });
    }),
  );
  const store = new KilnWebStore();
  await store.bootstrap();
  return store;
}

describe("task-rollup pure aggregation", () => {
  it("detects internal children vs orphans and aggregates status, priority, time, liveRate, tokens, and cost", () => {
    const p1 = mkTask("t-p1", {
      title: "支付重构",
      status: "queued",
      stage: "verify",
      updated_at: "2026-12-08T10:00:00.000Z",
      tokens: tok(1000, 200, 300),
      cost_usd: 0.05,
    });
    const c1 = mkTask("t-c1", {
      parent_id: "t-p1",
      status: "done",
      updated_at: "2026-12-08T10:05:00.000Z",
      tokens: tok(2000, 500, 400),
      cost_usd: 0.1,
    });
    const c2 = mkTask("t-c2", {
      parent_id: "t-p1",
      priority: "P1",
      status: "running",
      agent: "codex",
      model: "gpt-5",
      updated_at: "2026-12-08T10:12:00.000Z",
      tokens: tok(3000, 1000, 500),
      cost_usd: 0.2,
    });
    const c3 = mkTask("t-c3", {
      parent_id: "t-p1",
      priority: "P0",
      status: "waiting",
      updated_at: "2026-12-08T10:15:00.000Z",
      tokens: tok(500, 0, 100),
      cost_usd: 0.03,
    });
    const c4 = mkTask("t-c4", {
      parent_id: "t-p1",
      status: "cancelled",
      updated_at: "2026-12-08T10:20:00.000Z",
      tokens: tok(400, 0, 100),
      cost_usd: 0.02,
    });
    const orphan = mkTask("t-orphan", {
      parent_id: "t-missing",
      title: "孤儿子切片",
      status: "running",
    });

    const tasks = [p1, c1, c2, c3, c4, orphan];
    const byId = new Map(tasks.map((t) => [t.id, t]));
    expect(isInternalChildTask(c2, byId)).toBe(true);
    expect(isInternalChildTask(p1, byId)).toBe(false);
    expect(isInternalChildTask(orphan, byId)).toBe(false);

    const dec = mkDec("dec-c3", "t-c3", "是否保留旧接口？", "o1", "保留");
    const rolled = rollupTopLevelTasks(
      tasks,
      [dec],
      { "t-c2": 88, "t-orphan": 20 },
      { schema_version: 1, models: {} },
    );
    expect(rolled.map((r) => r.task.id)).toEqual(["t-p1", "t-orphan"]);

    const r1 = rolled[0]!;
    expect(r1.children.map((c) => c.id)).toEqual(["t-c1", "t-c2", "t-c3"]);
    expect(r1.allChildren).toHaveLength(4);
    expect(r1.hasSplitChildren).toBe(true);
    expect(r1.effectiveStatus).toBe("waiting");
    expect(r1.hasLiveWork).toBe(true);
    expect(r1.effectivePriority).toBe("P0");
    expect(r1.effectiveUpdatedAt).toBe("2026-12-08T10:15:00.000Z");
    expect(r1.liveRate).toBe(88);
    expect(r1.rolledUpTokens.total_tokens).toBe(8300);
    expect(r1.rolledUpCostUsd).toBeCloseTo(0.4, 6);
    expect(r1.activeWaitingTarget?.id).toBe("t-c3");
    expect(r1.activeWaitingDecision?.id).toBe("dec-c3");
    expect(r1.activeRunningChild?.id).toBe("t-c2");
    expect(r1.waitingCount).toBe(1);

    expect(
      computeParentRollup("t-p1", tasks, [dec], { "t-c2": 88 })?.rolledUpTokens.total_tokens,
    ).toBe(8300);
    expect(computeParentRollup("t-none", tasks)).toBeNull();
  });

  it("handles paused/running/queued states, mergeQueue mapping, and cancelled-parent waiting filter", () => {
    const tasks = [
      mkTask("t-pp", { status: "queued", stage: "verify" }),
      mkTask("t-pp-1", { parent_id: "t-pp", status: "done" }),
      mkTask("t-pp-2", { parent_id: "t-pp", status: "paused" }),
      mkTask("t-pr", { title: "父需求运行", status: "queued", stage: "verify" }),
      mkTask("t-pr-1", { parent_id: "t-pr", status: "running", agent: "codex", model: "gpt-5" }),
      mkTask("t-pr-2", {
        parent_id: "t-pr",
        status: "running",
        agent: "claude",
        model: "claude-sonnet",
      }),
      mkTask("t-pc", { status: "cancelled" }),
      mkTask("t-pc-1", { parent_id: "t-pc", status: "waiting" }),
    ];
    const rolled = rollupTopLevelTasks(tasks, [], { "t-pr-1": 30, "t-pr-2": 95 });
    const byId = new Map(rolled.map((r) => [r.task.id, r]));

    expect(byId.get("t-pp")?.effectiveStatus).toBe("paused");
    expect(byId.get("t-pr")?.effectiveStatus).toBe("running");
    expect(byId.get("t-pr")?.liveRate).toBe(125);
    expect(byId.get("t-pr")?.activeRunningChild?.id).toBe("t-pr-2");
    expect(collectWaitingTasks(tasks)).toHaveLength(0);

    const runDesc = describeRunningRequirement(byId.get("t-pr")!, "验真");
    expect(runDesc.stageTitle).toBe("实施 · 2 切片并行");
    expect(runDesc.execLabel).toBe("claude · claude-sonnet");

    const mq: MergeQueueEntry = {
      task_id: "t-pr-1",
      title: "子卡一",
      space: "kiln",
      state: "merging",
      position: 1,
      priority: "P2",
    };
    expect(resolveMergeQueueTarget(mq, new Map(tasks.map((t) => [t.id, t])))).toEqual({
      targetId: "t-pr",
      displayTitle: "父需求运行 (切片 t-pr-1)",
    });

    const board = partitionBoardRequirements(rolled, {
      spaceFilter: "all",
      priorityFilter: "all",
      matchPeriod: () => true,
    });
    expect(board.runningReqCount).toBe(1);
    expect(board.pausedReqCount).toBe(1);

    const qReq = rollupTopLevelTasks([
      mkTask("t-pq", { status: "queued" }),
      mkTask("t-pq-1", { parent_id: "t-pq", status: "done" }),
      mkTask("t-pq-2", { parent_id: "t-pq", status: "queued" }),
    ])[0]!;
    expect(describeQueuedRequirement(qReq, new Map(), new Map(), 0, 5)).toBe(
      "实施 · 1/2 完成 · 1 切片排队中",
    );
  });
});

describe("outer views integration", () => {
  beforeEach(() => {
    window.location.hash = "";
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders BoardView rolled-up active/waiting/done cards, Sidebar counts, and mergeQueue child mapping", async () => {
    const store = await mountStore(
      mkBoot({
        tasks: [
          mkTask("t-sr", {
            title: "多端同步重构",
            status: "queued",
            stage: "verify",
            tokens: tok(1000, 0, 500),
            cost_usd: 0.05,
          }),
          mkTask("t-sr-1", {
            parent_id: "t-sr",
            title: "切片1 协议层",
            status: "done",
            tokens: tok(2000, 0, 500),
            cost_usd: 0.1,
          }),
          mkTask("t-sr-2", {
            parent_id: "t-sr",
            title: "切片2 服务端",
            status: "running",
            agent: "codex",
            model: "gpt-5",
            tokens: tok(3000, 0, 1000),
            cost_usd: 0.2,
          }),
          mkTask("t-sr-3", {
            parent_id: "t-sr",
            title: "切片3 客户端",
            status: "running",
            agent: "claude",
            model: "claude-sonnet",
            tokens: tok(1500, 0, 500),
            cost_usd: 0.15,
          }),
          mkTask("t-sr-4", { parent_id: "t-sr", title: "切片4 验收", status: "queued" }),
          mkTask("t-sw", { title: "权限模型改造", status: "queued", stage: "verify" }),
          mkTask("t-sw-1", {
            parent_id: "t-sw",
            title: "RBAC 迁移切片",
            status: "waiting",
            priority: "P0",
          }),
          mkTask("t-sd", {
            title: "搜索索引升级",
            status: "done",
            stage: "deliver",
            tokens: tok(500, 0, 500),
            cost_usd: 0.04,
          }),
          mkTask("t-sd-1", {
            parent_id: "t-sd",
            title: "索引切片1",
            status: "done",
            tokens: tok(4000, 0, 1000),
            cost_usd: 0.26,
          }),
          mkTask("t-sd-2", {
            parent_id: "t-sd",
            title: "索引切片2",
            status: "done",
            tokens: tok(3000, 0, 1000),
            cost_usd: 0.2,
          }),
        ],
        pendingDecisions: [
          mkDec("dec-sw-1", "t-sw-1", "是否同步迁移历史角色数据？", "opt-yes", "同步迁移"),
        ],
        mergeQueue: [
          {
            task_id: "t-sr-2",
            title: "切片2 服务端",
            space: "kiln",
            state: "merging",
            position: 1,
            priority: "P2",
          },
        ],
        liveRates: {
          rates: { "t-sr-2": 60, "t-sr-3": 90 },
          totals: { costUsd: 1, tokPerSec: 150 },
        },
      }),
    );
    const openSpy = vi.spyOn(store, "openTask").mockImplementation(() => {});
    const decSpy = vi.spyOn(store, "submitDecision").mockResolvedValue(true);

    const { container } = render(
      <StoreContext.Provider value={store}>
        <Sidebar />
        <BoardView />
      </StoreContext.Provider>,
    );

    expect(document.getElementById("nBoard")?.textContent).toBe("3");
    expect(document.getElementById("nInbox")?.textContent).toBe("1");
    expect(container.querySelector('[data-space-row="kiln"] .space-live')?.textContent).toBe(
      "1 在跑",
    );
    expect(screen.queryByText("切片2 服务端")).toBeNull();
    expect(screen.queryByText("RBAC 迁移切片")).toBeNull();
    expect(screen.queryByRole("button", { name: "展开切片" })).toBeNull();

    const activeCol = container.querySelector('[data-col-status="active"]')!;
    expect(activeCol.textContent).toContain("多端同步重构");
    expect(activeCol.textContent).toContain("已裂变 1/4");
    expect(activeCol.textContent).toContain("实施 · 2 切片并行");
    expect(activeCol.textContent).toContain("150 tok/s");
    expect(activeCol.textContent).toContain("claude · claude-sonnet");
    expect(activeCol.textContent).toContain("10.0k · $0.50");

    const waitingCol = container.querySelector('[data-col-status="waiting"]') as HTMLElement;
    expect(waitingCol.textContent).toContain("权限模型改造");
    expect(waitingCol.textContent).toContain("子切片待决 · t-sw-1");
    fireEvent.click(within(waitingCol).getByRole("button", { name: "采纳推荐" }));
    expect(decSpy).toHaveBeenCalledWith("t-sw-1", {
      decision_id: "dec-sw-1",
      option_id: "opt-yes",
      action: "resume",
      apply_ledger_rule: false,
    });
    fireEvent.click(within(waitingCol).getByText("权限模型改造"));
    expect(openSpy).toHaveBeenCalledWith("t-sw");

    expect(container.querySelector('[data-col-status="done"]')!.textContent).toContain(
      "10.0k · $0.50 · 2 切片",
    );
    fireEvent.click(screen.getByRole("button", { name: /多端同步重构 \(切片 t-sr-2\)/ }));
    expect(openSpy).toHaveBeenCalledWith("t-sr");
  });

  it("anchors child waiting slice to parent in InboxView while submitting decision to child", async () => {
    const store = await mountStore(
      mkBoot({
        tasks: [
          mkTask("t-pib", { title: "计费系统迁移", status: "queued", stage: "verify" }),
          mkTask("t-cib", {
            parent_id: "t-pib",
            title: "账单对账切片",
            status: "waiting",
            priority: "P0",
          }),
        ],
        pendingDecisions: [
          mkDec("dec-ib", "t-cib", "对账差异容忍阈值是否设为 0.01？", "opt-ok", "确认 0.01"),
        ],
      }),
    );
    const openSpy = vi.spyOn(store, "openTask").mockImplementation(() => {});
    const decSpy = vi.spyOn(store, "submitDecision").mockResolvedValue(true);

    render(
      <StoreContext.Provider value={store}>
        <InboxView />
      </StoreContext.Provider>,
    );

    const list = screen.getByLabelText("待决定任务列表");
    expect(list.textContent).toContain("计费系统迁移");
    expect(list.textContent).toContain("子切片待决 · t-cib");
    expect(screen.getByRole("heading", { level: 2, name: "计费系统迁移" })).toBeTruthy();
    expect(screen.getByText("卡点位于实施切片 t-cib：账单对账切片")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "打开所属需求" }));
    expect(openSpy).toHaveBeenCalledWith("t-pib");
    fireEvent.click(screen.getByRole("button", { name: "查看切片现场" }));
    expect(openSpy).toHaveBeenCalledWith("t-cib");
    fireEvent.click(screen.getByRole("button", { name: "确认执行" }));
    expect(decSpy).toHaveBeenCalledWith(
      "t-cib",
      expect.objectContaining({ decision_id: "dec-ib", option_id: "opt-ok" }),
    );
  });

  it("rolls up UsageView ranking, UsagePanel L2/L3 popovers, and CommandPalette child search", async () => {
    const store = await mountStore(
      mkBoot({
        tasks: [
          mkTask("t-top", {
            title: "引擎缓存重构",
            status: "queued",
            stage: "verify",
            tokens: tok(1000, 200, 500),
            cost_usd: 0.1,
          }),
          mkTask("t-top-s1", {
            parent_id: "t-top",
            title: "Redis 适配切片",
            status: "running",
            agent: "codex",
            model: "gpt-5",
            tokens: tok(4000, 1000, 1000),
            cost_usd: 0.4,
          }),
          mkTask("t-top-s2", {
            parent_id: "t-top",
            title: "本地兜底切片",
            status: "running",
            agent: "claude",
            model: "claude-sonnet",
            tokens: tok(2000, 500, 500),
            cost_usd: 0.3,
          }),
          mkTask("t-top-old", {
            parent_id: "t-top",
            title: "废弃重试切片",
            status: "cancelled",
            tokens: tok(800, 0, 200),
            cost_usd: 0.2,
          }),
        ],
        usage: {
          inputTokens: 7800,
          cachedInputTokens: 1700,
          outputTokens: 2200,
          totalTokens: 10000,
          costUsd: 1.0,
          byAgent: {
            codex: {
              inputTokens: 5000,
              cachedInputTokens: 1200,
              outputTokens: 1500,
              totalTokens: 6500,
              costUsd: 0.6,
            },
            claude: {
              inputTokens: 2800,
              cachedInputTokens: 500,
              outputTokens: 700,
              totalTokens: 3500,
              costUsd: 0.4,
            },
          },
          byModel: {},
        },
        liveRates: {
          rates: { "t-top-s1": 75, "t-top-s2": 45 },
          totals: { costUsd: 1, tokPerSec: 120 },
        },
      }),
    );
    const openSpy = vi.spyOn(store, "openTask").mockImplementation(() => {});

    const usageView = render(
      <StoreContext.Provider value={store}>
        <UsageView />
      </StoreContext.Provider>,
    );
    const rank = screen.getByLabelText("按任务费用排行");
    expect(rank.querySelectorAll("button.rank-row")).toHaveLength(1);
    expect(rank.textContent).toContain("引擎缓存重构");
    expect(rank.textContent).toContain("2 切片");
    expect(rank.textContent).toContain("10.0k");
    expect(rank.textContent).toContain("$1.00");
    expect(screen.getByLabelText("按 Agent 与模型明细").textContent).toContain("75 tok/s");
    usageView.unmount();

    const sb = render(
      <StoreContext.Provider value={store}>
        <Statusbar />
      </StoreContext.Provider>,
    );
    expect(document.getElementById("upSessions")?.textContent).toBe("2/5");
    expect(sb.container.textContent).toContain("gpt-5");
    expect(sb.container.textContent).toContain("claude-sonnet");
    fireEvent.mouseEnter(document.getElementById("usagePanel")!);
    const l2 = await screen.findByRole("dialog", { name: "今日实时监控浮层" });
    expect(l2.textContent).toContain("引擎缓存重构");
    expect(l2.textContent).toContain("实施 · 2 切片并行");
    expect(l2.textContent).toContain("120 tok/s");
    const row = Array.from(l2.querySelectorAll(".up-pop-row")).find((e) =>
      e.textContent?.includes("引擎缓存重构"),
    ) as HTMLElement;
    fireEvent.mouseEnter(row);
    const l3 = await screen.findByRole("dialog", { name: "详细明细浮层" });
    expect(l3.textContent).toContain("$1.00");
    fireEvent.click(row);
    expect(openSpy).toHaveBeenCalledWith("t-top");
    sb.unmount();

    store.setPaletteOpen(true);
    const pal = render(
      <StoreContext.Provider value={store}>
        <CommandPalette />
      </StoreContext.Provider>,
    );
    const lb = screen.getByRole("listbox", { name: "命令与任务" });
    expect(lb.textContent).toContain("引擎缓存重构");
    expect(lb.textContent).not.toContain("Redis 适配切片");
    const input = screen.getByPlaceholderText(/搜索任务/);
    fireEvent.change(input, { target: { value: "Redis" } });
    await waitFor(() => expect(lb.textContent).toContain("t-top · 含切片 t-top-s1"));
    openSpy.mockClear();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(openSpy).toHaveBeenCalledWith("t-top");
    pal.unmount();
  });

  it("renders single-slice progress copy and orphan child fallback in App", async () => {
    await mountStore(
      mkBoot({
        tasks: [
          mkTask("t-ss", { title: "单切片推进需求", status: "queued", stage: "verify" }),
          mkTask("t-ss-1", {
            parent_id: "t-ss",
            title: "切片一",
            status: "running",
            agent: "codex",
            model: "gpt-5",
          }),
          mkTask("t-ss-2", { parent_id: "t-ss", title: "切片二", status: "queued" }),
          mkTask("t-orp", { parent_id: "t-gone", title: "孤儿子卡不应丢失", status: "queued" }),
        ],
        liveRates: { rates: { "t-ss-1": 55 } },
      }),
    );

    const { container } = render(<App />);
    await waitFor(() => expect(screen.getByText("单切片推进需求")).toBeTruthy());
    const active = container.querySelector('[data-col-status="active"]')!;
    expect(active.textContent).toContain("已裂变 0/2");
    expect(active.textContent).toContain("实施 · 1/2 切片推进中");
    expect(active.textContent).toContain("55 tok/s");
    expect(active.textContent).toContain("孤儿子卡不应丢失");
  });
});
