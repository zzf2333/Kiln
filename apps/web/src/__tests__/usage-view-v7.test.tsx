// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse } from "../api/types";
import { KilnWebStore, StoreContext } from "../state/store";
import { UsageView } from "../views/UsageView";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeUsageBootstrap(): BootstrapResponse {
  const now = "2026-12-07T09:00:00.000Z";
  return {
    version: "0.0.11",
    hostId: "local",
    activeSpace: "kiln",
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
    tasks: [
      {
        id: "t-u1",
        space: "kiln",
        parent_id: null,
        title: "用量页 V7 遥测重构",
        priority: "P1",
        effective_priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        status: "done",
        stage: "deliver",
        round: 1,
        agent: "agy",
        tokens: {
          input_tokens: 1_000_000,
          cached_input_tokens: 900_000,
          output_tokens: 100_000,
          total_tokens: 1_100_000,
        },
        tokens_by_model: {
          "gemini-pro": {
            inputTokens: 1_000_000,
            cachedInputTokens: 900_000,
            cacheWriteTokens: 0,
            outputTokens: 100_000,
            reasoningTokens: 0,
            totalTokens: 1_100_000,
            costUsd: 1.94,
          },
        },
        cost_usd: 1.94,
        contract_version: 1,
        created_at: now,
        updated_at: now,
      },
    ],
    decisions: [],
    usage: {
      inputTokens: 2_000_000,
      cachedInputTokens: 1_500_000,
      cacheWriteTokens: 0,
      outputTokens: 200_000,
      reasoningTokens: 0,
      totalTokens: 2_200_000,
      costUsd: 3.4,
      cacheNetSavedUsd: 2.1,
      byAgent: {
        agy: {
          inputTokens: 1_500_000,
          cachedInputTokens: 1_350_000,
          cacheWriteTokens: 0,
          outputTokens: 150_000,
          totalTokens: 1_650_000,
          costUsd: 2.5,
        },
        pi: {
          inputTokens: 500_000,
          cachedInputTokens: 150_000,
          cacheWriteTokens: 0,
          outputTokens: 50_000,
          totalTokens: 550_000,
          costUsd: 0.9,
        },
      },
      byModel: {
        "gemini-pro": {
          inputTokens: 1_500_000,
          cachedInputTokens: 1_350_000,
          cacheWriteTokens: 0,
          outputTokens: 150_000,
          totalTokens: 1_650_000,
          costUsd: 2.5,
        },
        "custom-local": {
          inputTokens: 500_000,
          cachedInputTokens: 150_000,
          cacheWriteTokens: 0,
          outputTokens: 50_000,
          totalTokens: 550_000,
          costUsd: 0.9,
        },
      },
      byAgentModel: {
        agy: {
          "gemini-pro": {
            inputTokens: 1_500_000,
            cachedInputTokens: 1_350_000,
            cacheWriteTokens: 0,
            outputTokens: 150_000,
            totalTokens: 1_650_000,
            costUsd: 2.5,
          },
        },
        pi: {
          "custom-local": {
            inputTokens: 500_000,
            cachedInputTokens: 150_000,
            cacheWriteTokens: 0,
            outputTokens: 50_000,
            totalTokens: 550_000,
            costUsd: 0.9,
          },
        },
      },
      byStage: {
        implement: {
          inputTokens: 1_000_000,
          cachedInputTokens: 900_000,
          cacheWriteTokens: 0,
          outputTokens: 100_000,
          reasoningTokens: 0,
          totalTokens: 1_100_000,
          costUsd: 1.94,
          cacheNetSavedUsd: 1.25,
          runCount: 4,
          reusedRunCount: 2,
        },
        review: {
          inputTokens: 1_000_000,
          cachedInputTokens: 600_000,
          cacheWriteTokens: 0,
          outputTokens: 100_000,
          reasoningTokens: 0,
          totalTokens: 1_100_000,
          costUsd: 1.46,
          cacheNetSavedUsd: 0.85,
          runCount: 2,
          reusedRunCount: 0,
        },
      },
      warmSessionStats: {
        totalImplementRuns: 4,
        reusedImplementRuns: 2,
        warmCacheHitRate: 90,
        coldCacheHitRate: 45,
      },
    },
    pricing: {
      schema_version: 1,
      updated_at: now,
      source: "manual",
      models: {
        "gemini-pro": { in: 3, cached: 0.15, out: 15 },
      },
    },
    budget: {
      daily: { scope: "daily", spent_usd: 1.4, limit_usd: null, ratio: null, level: "ok" },
      monthly: { scope: "monthly", spent_usd: 3.4, limit_usd: null, ratio: null, level: "ok" },
      soft_warning_ratio: 0.8,
      exclude_subscription_providers: false,
    },
    providerUsage: {},
    providers: [],
    roster: { schema_version: 1, roster: {} },
    workflow: { schema_version: 1, default_template_id: "standard_dev", templates: [] },
    scripts: [],
  } as unknown as BootstrapResponse;
}

describe("UsageView V7 Precision Ledger", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders unified hero KPI/budget frame, agent cost share, stage efficiency table, and native task ranking buttons", async () => {
    const boot = makeUsageBootstrap();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const target = typeof url === "string" ? url : url.toString();
      if (target === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
      }
      if (target === "/api/bootstrap") {
        return jsonResponse(boot);
      }
      return jsonResponse({ ok: true });
    });

    const store = new KilnWebStore();
    await store.bootstrap();
    const openTaskSpy = vi.spyOn(store, "openTask");
    const goSpy = vi.spyOn(store, "go");

    const { container } = render(
      <StoreContext.Provider value={store}>
        <UsageView />
      </StoreContext.Provider>,
    );

    expect(container.querySelector(".usage-v7-page")).not.toBeNull();
    expect(container.querySelector(".stats.v7-u-kpi-strip")).not.toBeNull();
    expect(container.querySelector(".v7-tok-bar")).not.toBeNull();
    expect(container.querySelector(".v7-hit-bar")).not.toBeNull();

    // Agent share bar & missing price shortcut
    const agentSection = screen.getByLabelText("按 Agent 与模型明细");
    expect(within(agentSection).getByLabelText("Agent 费用占比")).toBeTruthy();
    expect(within(agentSection).getByRole("button", { name: "未配置单价 · 补录" })).toBeTruthy();

    // Stage efficiency ledger table & unique percentage match
    const stageSection = screen.getByLabelText("阶段缓存与热复用效率");
    const stageTable = stageSection.querySelector("table.v7-stage-table");
    expect(stageTable).not.toBeNull();
    expect(within(stageSection).getByText("实施")).toBeTruthy();
    expect(within(stageSection).getByText("implement")).toBeTruthy();
    expect(within(stageSection).getByText("90%")).toBeTruthy();
    expect(within(stageSection).getByText("均值 75%")).toBeTruthy();

    // Task ranking uses native <button> rows (zero clickable div) and navigates on click
    const rankSection = screen.getByLabelText("按任务费用排行");
    const rankBtn = rankSection.querySelector("button.rank-row.v7-rank-row");
    expect(rankBtn).not.toBeNull();
    expect(rankBtn?.tagName).toBe("BUTTON");
    fireEvent.click(rankBtn!);
    expect(openTaskSpy).toHaveBeenCalledWith("t-u1");

    // Unconfigured budget CTA routes directly to limits settings
    fireEvent.click(screen.getByRole("button", { name: "前往配置限额与熔断" }));
    await waitFor(() => {
      expect(goSpy).toHaveBeenCalledWith("settings", { settingsTab: "limits" });
    });
  });

  it("handles configured warning/exceeded budgets, 4-segment cache write bar, live tok/s, cooldown badge, empty byAgentModel fallback, and period filters", async () => {
    const boot = makeUsageBootstrap();
    const oldTs = "2020-01-01T00:00:00.000Z";
    boot.tasks = [
      {
        ...boot.tasks[0]!,
        id: "t-live-old",
        status: "running",
        agent: "antigravity",
        created_at: oldTs,
        updated_at: oldTs,
      },
    ];
    boot.usage.cacheWriteTokens = 250_000;
    boot.usage.byAgent.antigravity = {
      inputTokens: 100,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 10,
      totalTokens: 110,
      costUsd: 0.01,
    };
    boot.usage.byAgentModel = {};
    boot.usage.byStage = undefined;
    boot.usage.warmSessionStats = undefined;
    boot.liveRates = {
      rates: { "t-live-old": 42 },
      totals: { costUsd: 3.4, tokPerSec: 42 },
    };
    boot.budget = {
      daily: { scope: "daily", spent_usd: 8.5, limit_usd: 10, ratio: 0.85, level: "warning" },
      monthly: { scope: "monthly", spent_usd: 52, limit_usd: 50, ratio: 1.04, level: "exceeded" },
      soft_warning_ratio: 0.75,
      exclude_subscription_providers: true,
      computed_at: "2026-12-07T09:00:00.000Z",
    };
    boot.providers = [
      {
        provider_id: "agy",
        label: "Antigravity",
        installed: true,
        authenticated: true,
        status: "cooldown",
        cooldown_until: "2026-12-07T12:00:00.000Z",
      },
    ] as unknown as BootstrapResponse["providers"];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const target = typeof url === "string" ? url : url.toString();
      if (target === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
      }
      if (target === "/api/bootstrap") {
        return jsonResponse(boot);
      }
      return jsonResponse({ ok: true });
    });

    const store = new KilnWebStore();
    await store.bootstrap();
    const goSpy = vi.spyOn(store, "go");
    const syncSpy = vi.spyOn(store, "syncPricing").mockResolvedValue(true);

    const { container } = render(
      <StoreContext.Provider value={store}>
        <UsageView />
      </StoreContext.Provider>,
    );

    // 4-segment token composition bar + live tok/s + soft_warning_ratio 75%
    expect(container.querySelector(".v7-tok-bar .seg-write")).not.toBeNull();
    expect(container.querySelector(".v7-u-live-val")?.textContent).toContain("42");
    const budgetSection = screen.getByLabelText("USD 预算水位");
    expect(budgetSection.textContent).toContain("软预警 75%");
    expect(within(budgetSection).getByText("预警")).toBeTruthy();
    expect(within(budgetSection).getByText("已熔断")).toBeTruthy();
    fireEvent.click(within(budgetSection).getByRole("button", { name: "调整限额" }));
    expect(goSpy).toHaveBeenCalledWith("settings", { settingsTab: "limits" });

    // Cooldown, live agent tok/s, antigravity tone, + fallback to usage.byModel when byAgentModel is empty
    const agentSection = screen.getByLabelText("按 Agent 与模型明细");
    expect(agentSection.textContent).toContain("429 冷却中");
    expect(agentSection.querySelector("td.live")?.textContent).toBe("42 tok/s");
    expect(agentSection.querySelector('.v7-u-share-dot[data-agent-tone="agy"]')).not.toBeNull();
    expect(within(agentSection).getByText("gemini-pro")).toBeTruthy();
    expect(within(agentSection).getByText("custom-local")).toBeTruthy();

    // Sync pricing button
    fireEvent.click(screen.getByRole("button", { name: "同步单价" }));
    expect(syncSpy).toHaveBeenCalledWith({ force: true });

    // Period toggle to 今日 shows empty fallback for old task
    fireEvent.click(screen.getByRole("button", { name: "今日" }));
    expect(screen.getByText("当前时间区间暂无任务消耗记录")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "全部" }));
    expect(screen.getByText("t-live-old")).toBeTruthy();
  });
});
