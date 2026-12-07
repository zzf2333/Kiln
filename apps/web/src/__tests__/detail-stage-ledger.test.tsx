// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildWorkflowPreset, type StageId } from "@kiln/protocol/web";
import type { TaskDetailResponse } from "../api/types";
import { DetailStageLedger } from "../components/detail/DetailStageLedger";
import { normalizeTaskRuns } from "../components/detail/detailHelpers";
import {
  cleanMdExcerpt,
  parseReceiptDocument,
  summarizeGatePassLine,
} from "../components/detail/receiptParser";
import { deriveStageLedgerModel } from "../components/detail/stageLedgerModel";
import { getPipelineStages } from "../state/format";

afterEach(() => {
  cleanup();
});

function buildRichTaskDetail(): TaskDetailResponse {
  const now = "2026-12-07T08:00:00.000Z";
  return {
    card: {
      schema_version: 1,
      id: "t-v7-test",
      title: "V7 精密台账单测任务",
      space: "kiln",
      priority: "P1",
      track: "L2",
      workspace_mode: "git_worktree",
      parent: null,
      depends_on: [],
      contract_version: 1,
      contract: {
        goal: "完整落地 V7 阶段手风琴并验证所有交互链路",
        end: "单测全过且截图入库",
        accept_cmd: "pnpm test",
        accept_files_hash: "sha256:v7",
        scope: ["apps/web/src/**"],
        deliver: { mode: "merge_main", cmd: null },
        human_accept: true,
        external_actions: "ask",
      },
      limits: {
        retries_per_stage: 2,
        review_rounds: 3,
        advisor_calls: 1,
        max_tokens: 500_000,
      },
      created_at: now,
      updated_at: "2026-12-07T08:25:00.000Z",
    },
    state: {
      status: "done",
      stage: "deliver",
      round: 2,
      activeRunId: null,
      priority: "P1",
      effectivePriority: "P1",
      track: "L2",
      contractVersion: 1,
      updatedAt: "2026-12-07T08:25:00.000Z",
    },
    brief: "# 立项说明\n完成详情页改造。",
    plan: "# PLAN\n按三步执行。",
    decisions: "",
    pendingDecision: null,
    ledgerProposals: [],
    usageTurns: [
      {
        run_id: "r-impl-1",
        turn_id: "turn-1",
        task_id: "t-v7-test",
        agent: "pi",
        model: "claude-sonnet-4",
        input_tokens: 10000,
        cached_input_tokens: 8000,
        output_tokens: 1500,
        provider_cost_usd: 0.18,
        recorded_at: "2026-12-07T08:02:00.000Z",
      },
      {
        run_id: "r-adv-1",
        turn_id: "turn-2",
        task_id: "t-v7-test",
        agent: "agy",
        model: "gemini-pro",
        input_tokens: 4000,
        cached_input_tokens: 2000,
        output_tokens: 500,
        provider_cost_usd: 0.06,
        recorded_at: "2026-12-07T08:05:00.000Z",
      },
    ],
    usage: {
      inputTokens: 14000,
      cachedInputTokens: 10000,
      outputTokens: 2000,
      totalTokens: 16000,
      costUsd: 0.24,
      byAgent: {},
      byModel: {},
    },
    runs: [
      {
        dirName: "001-plan",
        meta: {
          schema_version: 1,
          run_id: "r-plan-1",
          task_id: "t-v7-test",
          stage: "plan",
          round: 1,
          role: "intake",
          contract_version: 1,
          backend_id: "agy",
          agent: "agy",
          model: "gemini-pro",
          session_ref: { backendId: "agy", sessionId: "s-plan" },
          started_at: "2026-12-07T08:00:30.000Z",
        },
        handoff: null,
        receipt: `---\nverdict: pass\nchosen_approach: "采用 V7 单步互斥台账"\n---\n## 方案\n完成设计`,
        gate: null,
        events: [],
        eventsCount: 0,
        status: "done",
      },
      {
        dirName: "002-implement",
        meta: {
          schema_version: 1,
          run_id: "r-impl-1",
          task_id: "t-v7-test",
          stage: "implement",
          round: 1,
          role: "worker",
          contract_version: 1,
          backend_id: "pi",
          agent: "pi",
          model: "claude-sonnet-4",
          session_ref: {
            backendId: "pi",
            sessionId: "s-impl-1",
            meta: { providerSessionId: "ps-impl-1" },
          },
          started_at: "2026-12-07T08:01:00.000Z",
        },
        handoff: null,
        receipt: `---\nverdict: fail\nchanged_paths:\n  - apps/web/src/views/DetailView.tsx\n---\n首轮遇到样式错位。`,
        gate: {
          schema_version: 1,
          run_id: "r-impl-1",
          contract_version: 1,
          schema_ok: true,
          scope_ok: true,
          artifacts_ok: true,
          out_of_scope_paths: [],
          frozen_files_changed: [],
          accept_exit_code: 0,
          accept_duration_ms: 420,
          accept_cmd: "pnpm test",
          accept_output: "Tests  12 passed (12)",
          escalated_to_l2: false,
          checked_at: "2026-12-07T08:04:00.000Z",
        },
        session: {
          backendId: "pi",
          sessionId: "s-impl-1",
          providerSessionId: "ps-impl-1",
          providerSessionPath: null,
          displaySessionId: "ps-impl-1",
          cwd: "/tmp/wt",
          tuiSupported: true,
          tuiCommandPreview: "pi --session ps-impl-1",
          tuiUnavailableReason: null,
        },
        events: [],
        eventsCount: 2,
        status: "done",
      },
      {
        dirName: "003-advise",
        meta: {
          schema_version: 1,
          run_id: "r-adv-1",
          task_id: "t-v7-test",
          stage: "advise",
          round: 1,
          role: "advisor",
          contract_version: 1,
          backend_id: "agy",
          agent: "agy",
          model: "gemini-pro",
          session_ref: { backendId: "agy", sessionId: "s-adv-1" },
          started_at: "2026-12-07T08:04:30.000Z",
        },
        handoff: null,
        receipt: `---\ndecision_kind: stuck_recovery\nchosen_approach: >\n  改用 1:1 阶段分组手风琴消除卡片嵌套。\nrequires_human_approval: false\n---\n### 实证根因\n**首次停滞（\`implement-r2\`）**：嵌套圆角盒过多导致层次模糊。\n\n### 恢复方案\n- **严禁在 \`Canvas.ts\` 未保护前运行 \`vitest\`**。`,
        gate: null,
        events: [],
        eventsCount: 1,
        status: "done",
      },
      {
        dirName: "004-review",
        meta: {
          schema_version: 1,
          run_id: "r-rev-1",
          task_id: "t-v7-test",
          stage: "review",
          round: 1,
          role: "reviewer",
          contract_version: 1,
          backend_id: "agy",
          agent: "agy",
          model: "gemini-pro",
          session_ref: { backendId: "agy", sessionId: "s-rev-1" },
          started_at: "2026-12-07T08:06:00.000Z",
        },
        handoff: null,
        receipt: `---\nverdict: changes_requested\np0: 0\np1: 1\np2: 1\nfindings:\n  - severity: P1\n    title: 缺少窄屏媒体查询断点\n    location: detail-stage-ledger.css:320\n    detail: 在 390px 下 4 栏遥测条未切换单列。\n  - severity: P2\n    title: 补充 cacheHitPct 边界单测\n    location: stageLedgerModel.test.ts:1\n    detail: inputTokens 为 0 时应返回 0%。\n---\n请修复 P1 后复审。`,
        gate: null,
        events: [],
        eventsCount: 0,
        status: "done",
      },
      {
        dirName: "005-implement",
        meta: {
          schema_version: 1,
          run_id: "r-impl-2",
          task_id: "t-v7-test",
          stage: "implement",
          round: 2,
          role: "worker",
          contract_version: 1,
          backend_id: "pi",
          agent: "pi",
          model: "claude-sonnet-4",
          session_ref: {
            backendId: "pi",
            sessionId: "s-impl-2",
            meta: { providerSessionId: "ps-impl-2" },
          },
          started_at: "2026-12-07T08:10:00.000Z",
        },
        handoff: null,
        receipt: `---\nverdict: pass\nchanged_paths: [apps/web/src/styles/detail-stage-ledger.css]\n---\n已补充 680px 单列断点和单测。`,
        gate: null,
        events: [],
        eventsCount: 1,
        status: "done",
      },
      {
        dirName: "006-accept",
        meta: {
          schema_version: 1,
          run_id: "r-acc-1",
          task_id: "t-v7-test",
          stage: "accept",
          round: 1,
          role: "verifier",
          contract_version: 1,
          backend_id: "agy",
          agent: "agy",
          model: "gemini-pro",
          session_ref: { backendId: "agy", sessionId: "s-acc-1" },
          started_at: "2026-12-07T08:15:00.000Z",
        },
        handoff: null,
        receipt: null,
        gate: null,
        acceptReport: {
          schema_version: 1,
          run_id: "r-acc-1",
          contract_version: 1,
          checked_at: "2026-12-07T08:16:00.000Z",
          entry_kind: "http_server",
          entry_mode: "browser",
          verdict: "pass",
          gate_ok: true,
          rejection_reasons: [],
          services: [],
          traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
          evidence_files: [
            {
              rel_path: "evidence/v7-desktop.png",
              kind: "image",
              size_bytes: 24500,
              mime_type: "image/png",
              valid: true,
            },
          ],
          scenarios: [
            {
              name: "验证 1:1 阶段手风琴与截图画廊",
              status: "pass",
              note: "手风琴互斥展开正常，截图渲染清晰。",
            },
          ],
        },
        events: [],
        eventsCount: 0,
        status: "done",
      },
    ],
  };
}

describe("V7 receiptParser & stageLedgerModel & DetailStageLedger", () => {
  it("parses RECEIPT.md YAML findings, scenarios with nested evidence_files, multiline scalars, and cleans markdown excerpts", () => {
    const doc = parseReceiptDocument(
      `---\nverdict: changes_requested\np0: 0\np1: 1\np2: 1\nchosen_approach: >\n  改为单步互斥手风琴。\nchanged_paths:\n  - a.ts\n  - b.ts\nscenarios:\n  - name: "登录跳转"\n    status: pass\n    evidence_files:\n      - .kiln/runs/r1/shot1.png\n      - .kiln/runs/r1/shot2.png\n    note: 验证跳转成功。\nfindings:\n  - severity: P1\n    title: 断行溢出\n    location: file.css:12\n    detail: |\n      第一段说明。\n\n      - 子条目 A\n      - 子条目 B\n---\n| col | val |\n|---|---|\n## 小结\n已修复 \`broken_tick`,
    );
    expect(doc.verdict).toBe("changes_requested");
    expect(doc.p1).toBe(1);
    expect(doc.chosenApproach).toBe("改为单步互斥手风琴。");
    expect(doc.changedPaths).toEqual(["a.ts", "b.ts"]);
    expect(doc.scenarios).toEqual([{ name: "登录跳转", status: "pass", note: "验证跳转成功。" }]);
    expect(doc.findings).toEqual([
      {
        severity: "P1",
        title: "断行溢出",
        location: "file.css:12",
        detail: "第一段说明。 - 子条目 A - 子条目 B",
      },
    ]);
    expect(cleanMdExcerpt(doc.body, 40)).not.toContain("| col |");
    expect(summarizeGatePassLine("run ok\nTests  45 passed (45)", "pnpm test", 0, 500)).toBe(
      "Tests  45 passed (45)",
    );
  });

  it("derives 1:1 aligned stage groups with folded advise runs, synthetic verify gates, exact turns usage, and causal jump links", () => {
    const detail = buildRichTaskDetail();
    const nowMs = Date.parse("2026-12-07T08:30:00.000Z");
    const runs = normalizeTaskRuns(detail, nowMs);
    const stages = getPipelineStages(
      detail.state.track,
      detail.card.contract.human_accept,
      buildWorkflowPreset("full_delivery"),
    );
    const model = deriveStageLedgerModel({
      detail,
      pipelineStages: stages,
      normalizedRuns: runs,
      nowMs,
      pricing: null,
      rosterNames: { worker: { name: "主力开发" } },
    });

    expect(model.groups.map((g) => g.stageId)).toEqual([
      "intake",
      "plan",
      "implement",
      "verify",
      "accept",
      "review",
      "deliver",
    ]);

    const implGroup = model.groups.find((g) => g.stageId === "implement")!;
    expect(implGroup.items.map((it) => it.tabLabel)).toEqual(["R1", "AD 顾问救援", "R2"]);
    expect(implGroup.items[0]!.cacheHitPct).toBe(80);
    expect(implGroup.items[0]!.costText).toBe("$0.18");
    expect(implGroup.items[1]!.advisorDetail?.triggerProblem).toContain("嵌套圆角盒过多");

    const revGroup = model.groups.find((g) => g.stageId === "review")!;
    expect(revGroup.items[0]!.jumpToFixItemId).toBe(implGroup.items[2]!.id);
    expect(revGroup.items[0]!.findings).toHaveLength(2);

    const implR2 = implGroup.items[2]!;
    expect(implR2.upstreamTrigger?.sourceItemId).toBe(revGroup.items[0]!.id);
    expect(implR2.upstreamTrigger?.issues[0]).toContain("[P1] 缺少窄屏媒体查询断点");

    const verifyGroup = model.groups.find((g) => g.stageId === "verify")!;
    expect(verifyGroup.items).toHaveLength(1);
    expect(verifyGroup.items[0]!.isSynthetic).toBe(true);
    expect(verifyGroup.items[0]!.run).toBeNull();
    expect(verifyGroup.items[0]!.rawReceipt).toBeNull();
    expect(verifyGroup.items[0]!.upstreamTrigger).toBeNull();
    expect(verifyGroup.items[0]!.gatePassSummary).toBe("Tests  12 passed (12)");
  });

  it("renders mutually exclusive accordion, switches rounds inside stage, expands P2 findings, jumps across stages, and opens accept image lightbox", () => {
    const detail = buildRichTaskDetail();
    const nowMs = Date.parse("2026-12-07T08:30:00.000Z");
    const runs = normalizeTaskRuns(detail, nowMs);
    const stages: StageId[] = [
      "intake",
      "plan",
      "implement",
      "verify",
      "accept",
      "review",
      "deliver",
    ];
    const model = deriveStageLedgerModel({
      detail,
      pipelineStages: stages,
      normalizedRuns: runs,
      nowMs,
      pricing: null,
      rosterNames: {},
    });

    const openTuiSpy = vi.fn();
    const lightboxSpy = vi.fn();

    function ControlledHarness() {
      const [openStageId, setOpenStageId] = useState<StageId | null>("implement");
      const [activeByStage, setActiveByStage] = useState<Record<string, string>>({});
      return (
        <DetailStageLedger
          taskId={detail.card.id}
          model={model}
          runsCount={runs.length}
          openStageId={openStageId}
          activeItemByStage={activeByStage}
          authMode="local"
          onToggleStage={(sid) => setOpenStageId((cur) => (cur === sid ? null : sid))}
          onToggleCollapseAll={() =>
            setOpenStageId((cur) => (cur ? null : model.defaultFocus.stageId))
          }
          onSelectItem={(sid, itemId) => {
            setOpenStageId(sid);
            setActiveByStage((prev) => ({ ...prev, [sid]: itemId }));
          }}
          onJumpToItem={(itemId) => {
            const trg = model.itemLookup[itemId];
            if (trg) {
              setOpenStageId(trg.stageId);
              setActiveByStage((prev) => ({ ...prev, [trg.stageId]: trg.itemId }));
            }
          }}
          onOpenRunTui={openTuiSpy}
          onQuickSteer={async () => true}
          onOpenCustomLightbox={lightboxSpy}
        />
      );
    }

    const { container } = render(<ControlledHarness />);

    // 1. Strict single-stage open invariant & R1/AD/R2 tabs inside implement
    expect(container.querySelectorAll('.stage-row[data-open="true"]').length).toBe(1);
    const adTab = screen.getByRole("tab", { name: "AD 顾问救援" });
    fireEvent.click(adTab);
    expect(screen.getByText("01 · 实证根因与触发问题")).toBeTruthy();
    const adSection = screen.getByLabelText("技术顾问救援裁决");
    expect(adSection.textContent).not.toContain("`");
    expect(adSection.textContent).not.toContain("**");
    expect(adSection.querySelector("code.rich-code")?.textContent).toBe("implement-r2");

    // 2. Click open TUI button on R1 tab
    fireEvent.click(screen.getByRole("tab", { name: "R1" }));
    fireEvent.click(screen.getByRole("button", { name: "打开原生 TUI" }));
    expect(openTuiSpy).toHaveBeenCalledWith("t-v7-test", "002-implement");

    // 3. Click review stage -> implement closes (still only 1 open), P1 shown & P2 folded
    fireEvent.click(screen.getByRole("button", { name: /06.*审查/ }));
    const openRowsAfterRev = container.querySelectorAll('.stage-row[data-open="true"]');
    expect(openRowsAfterRev.length).toBe(1);
    expect(openRowsAfterRev[0]?.getAttribute("data-stage-id")).toBe("review");
    expect(screen.getByText("缺少窄屏媒体查询断点")).toBeTruthy();
    expect(screen.queryByText("补充 cacheHitPct 边界单测")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "展开其余 1 项 P2" }));
    expect(screen.getByText("补充 cacheHitPct 边界单测")).toBeTruthy();

    // 4. Cross-stage jump from review finding to implement R2 fix round
    fireEvent.click(screen.getByRole("button", { name: /定位修复轮「R2」/ }));
    expect(
      container.querySelector('.stage-row[data-open="true"]')?.getAttribute("data-stage-id"),
    ).toBe("implement");
    expect(screen.getByText(/本轮承接修复来源：审查 R1/)).toBeTruthy();

    // 5. Switch to accept stage -> real screenshot card & Lightbox callback
    fireEvent.click(screen.getByRole("button", { name: /05.*验收/ }));
    const thumbBtn = screen.getByRole("button", { name: /evidence\/v7-desktop\.png/ });
    const img = thumbBtn.querySelector("img") as HTMLImageElement | null;
    expect(img?.getAttribute("src")).toContain(
      "/api/tasks/t-v7-test/runs/006-accept/evidence?path=evidence%2Fv7-desktop.png",
    );
    fireEvent.click(thumbBtn);
    expect(lightboxSpy).toHaveBeenCalledTimes(1);
  });
});
