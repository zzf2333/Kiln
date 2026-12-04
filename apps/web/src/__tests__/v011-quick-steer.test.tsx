// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { TaskDetailResponse } from "../api/types";
import { DetailActiveRunStage } from "../components/detail/DetailActiveRunStage";
import { normalizeTaskRuns } from "../components/detail/detailHelpers";

afterEach(() => {
  cleanup();
});

describe("v0.0.11 Step 4: DetailActiveRunStage default Enter interrupts & Shift+Enter queues steer", () => {
  it("submits interrupt: true on plain Enter, interrupt: false on Shift+Enter, and keeps button semantics", async () => {
    const steerCalls: Array<{ message: string; interrupt: boolean }> = [];
    const cardDetail: TaskDetailResponse = {
      card: {
        schema_version: 1,
        id: "t-live-v011",
        title: "Live Steer V0.0.11",
        space: "local",
        priority: "P1",
        track: "L1",
        workspace_mode: "scratch_dir",
        parent: null,
        depends_on: [],
        contract_version: 1,
        contract: {
          goal: "g",
          end: "e",
          accept_cmd: "echo ok",
          accept_files_hash: "pending",
          scope: ["."],
          deliver: { mode: "manual", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 100000 },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      state: {
        status: "running",
        stage: "implement",
        round: 1,
        activeRunId: "run-1",
        contractVersion: 1,
        priority: "P1",
        effectivePriority: "P1",
        track: "L1",
        updatedAt: new Date().toISOString(),
      },
      pendingDecision: null,
      ledgerProposals: [],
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
      brief: "# b",
      plan: "",
      research: "",
      decisions: "",
      runs: [
        {
          dirName: "001-implement",
          meta: {
            schema_version: 1,
            run_id: "run-1",
            task_id: "t-live-v011",
            contract_version: 1,
            stage: "implement",
            round: 1,
            role: "worker",
            backend_id: "fake",
            agent: "codex",
            model: "gpt-5.4",
            session_ref: { backendId: "fake", sessionId: "s-1" },
            started_at: new Date().toISOString(),
          },
          events: [],
          eventsCount: 0,
          handoff: null,
          receipt: null,
          gate: null,
        },
      ],
    };

    const normRuns = normalizeTaskRuns(cardDetail, Date.now());
    render(
      <DetailActiveRunStage
        detail={cardDetail}
        normalizedRuns={normRuns}
        selectedIdx={0}
        selectedRun={normRuns[0]}
        authMode="local"
        rosterNames={{}}
        showHandoff={false}
        showRawEvents={false}
        onToggleRawEvents={() => {}}
        onSelectRun={() => {}}
        onOpenRunTui={() => {}}
        onQuickSteer={async (message, interrupt) => {
          steerCalls.push({ message, interrupt });
          return true;
        }}
      />,
    );

    const input = screen.getByLabelText("中途纠偏指令");

    fireEvent.change(input, { target: { value: "默认 Enter 打断转向" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(steerCalls).toEqual([{ message: "默认 Enter 打断转向", interrupt: true }]);
    });

    fireEvent.change(input, { target: { value: "Shift+Enter 仅追加纠偏" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    await waitFor(() => {
      expect(steerCalls).toHaveLength(2);
      expect(steerCalls[1]).toEqual({ message: "Shift+Enter 仅追加纠偏", interrupt: false });
    });
  });
});
