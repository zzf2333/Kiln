import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LimitsConfigSchema,
  TaskCardSchema,
  type GateReport,
  type RunEvent,
  type TaskCard,
} from "@kiln/protocol";
import { PiRpcBackend } from "../../backend/pi-rpc.js";
import { evaluateWorkerStageOutcome, type StageCounters } from "../../state/index.js";
import {
  DEFAULT_TOOL_STALL_TIMEOUT_SEC,
  createRunActivityState,
  decideStallRecoveryAction,
  evaluateRunStallState,
  formatStallAbortDetail,
  formatStallAdvisorQuestion,
  getInFlightTool,
  updateRunActivityFromEvent,
} from "../stall-watchdog.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Track 1 Reliability Hardening", () => {
  it("enforces tiered stall timeouts (120s/180s for hung tool vs 600s/1200s for thinking) and circuit-breaks hung tools straight to advisor", () => {
    const parsedLimits = LimitsConfigSchema.parse({
      schema_version: 1,
      stall_timeout_sec: 600,
      tool_stall_timeout_sec: 180,
    });
    expect(parsedLimits.tool_stall_timeout_sec).toBe(DEFAULT_TOOL_STALL_TIMEOUT_SEC);

    const activity = createRunActivityState();
    updateRunActivityFromEvent(
      activity,
      {
        kind: "tool",
        at: "2026-12-05T00:00:00.000Z",
        name: "bash",
        target: "npx vitest run test/hang.test.tsx",
        phase: "start",
      },
      1_000,
    );
    expect(getInFlightTool(activity)).toEqual({
      name: "bash",
      target: "npx vitest run test/hang.test.tsx",
    });

    // At 125s during an in-flight tool -> soft_warn (180s * 2/3 = 120s)
    const toolSoft = evaluateRunStallState({
      silentMs: 125_000,
      stallTimeoutMs: 600_000,
      toolStallTimeoutMs: 180_000,
      inFlightTool: getInFlightTool(activity),
      alreadyWarned: false,
      probeResult: { alive: true, status: "running" },
    });
    expect(toolSoft.action).toBe("soft_warn");
    if (toolSoft.action === "soft_warn") {
      expect(toolSoft.stalledTool?.name).toBe("bash");
    }

    // At 180s during an in-flight tool -> abort_hard_timeout
    const toolHard = evaluateRunStallState({
      silentMs: 180_000,
      stallTimeoutMs: 600_000,
      toolStallTimeoutMs: 180_000,
      inFlightTool: getInFlightTool(activity),
      alreadyWarned: true,
      probeResult: { alive: true, status: "running" },
    });
    expect(toolHard.action).toBe("abort_hard_timeout");
    const detail = formatStallAbortDetail(
      "abort_hard_timeout",
      toolHard.silentSec,
      getInFlightTool(activity) ?? undefined,
    );
    expect(detail).toContain("bash: npx vitest run test/hang.test.tsx");
    expect(
      formatStallAdvisorQuestion({
        title: "Chart",
        stage: "implement",
        stalledCountOnStage: 1,
        abortReason: detail,
        stalledTool: getInFlightTool(activity)!,
      }),
    ).toContain("npx vitest run test/hang.test.tsx");

    // Hung tool skips blind retry_stage on first stall when advisor is available
    expect(
      decideStallRecoveryAction({
        stalledCountOnStage: 1,
        stageRetries: 0,
        maxStageRetries: 2,
        canAdvise: true,
        stalledTool: getInFlightTool(activity),
      }),
    ).toBe("invoke_advisor");

    // Once tool ends / model is thinking, falls back to standard 600s/1200s threshold & first-stall retry_stage
    updateRunActivityFromEvent(
      activity,
      { kind: "tool", at: "2026-12-05T00:01:00.000Z", name: "bash", phase: "end" },
      61_000,
    );
    expect(getInFlightTool(activity)).toBeNull();
    expect(
      evaluateRunStallState({
        silentMs: 180_000,
        stallTimeoutMs: 600_000,
        toolStallTimeoutMs: 180_000,
        inFlightTool: null,
        alreadyWarned: false,
        probeResult: { alive: true, status: "running" },
      }),
    ).toEqual({ action: "none", silentSec: 180 });
    expect(
      decideStallRecoveryAction({
        stalledCountOnStage: 1,
        stageRetries: 0,
        maxStageRetries: 2,
        canAdvise: true,
        stalledTool: null,
      }),
    ).toBe("retry_stage");
  });

  it("flushes incremental Pi usage on message_end and preserves spent tokens when cancel() force-kills a hung tool", async () => {
    const dir = makeTempDir("kiln-pi-abort-usage-");
    const fakePi = path.join(dir, "fake-pi.mjs");
    fs.writeFileSync(
      fakePi,
      `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    send({ id: msg.id, type: "response", success: true, data: { sessionId: "s-hang" } });
  } else if (msg.type === "prompt") {
    send({ id: msg.id, type: "response", success: true, data: {} });
    send({
      type: "message_end",
      message: {
        role: "assistant",
        usage: { input: 200, cacheRead: 1000, cacheWrite: 50, output: 80, reasoning: 20, cost: { total: 0.02 } }
      }
    });
    send({ type: "tool_execution_start", toolName: "bash", args: { command: "sleep 9999" } });
    // Intentionally ignore subsequent abort RPC so cancel() force-closes proc
  }
});`,
      "utf8",
    );

    const backend = new PiRpcBackend({
      provider: {
        id: "pi",
        label: "Pi",
        adapter: "pi_rpc",
        enabled: true,
        command: process.execPath,
        args: [fakePi, "--mode", "rpc"],
        env: {},
        custom_models: ["m1"],
      },
      cancelTimeoutMs: 120,
    });

    try {
      const ref = await backend.start({
        runId: "r-hung-pi",
        taskId: "t-hung",
        role: "worker",
        agent: "pi",
        model: "m1",
        cwd: dir,
        prompt: "run",
        freshContext: false,
      });

      const collected: RunEvent[] = [];
      const iterDone = (async () => {
        for await (const ev of backend.events(ref)) {
          collected.push(ev);
          if (ev.kind === "tool" && ev.phase === "start") {
            void backend.cancel(ref);
          }
        }
      })();
      await iterDone;

      const usages = collected.filter(
        (e): e is Extract<RunEvent, { kind: "usage" }> => e.kind === "usage",
      );
      expect(usages).toHaveLength(1);
      expect(usages[0]).toMatchObject({
        uncachedInputTokens: 200,
        cacheReadTokens: 1000,
        cacheWriteTokens: 50,
        outputTokens: 80,
        providerCostUsd: 0.02,
      });
      expect(collected.at(-1)).toMatchObject({ kind: "exit", reason: "cancelled" });
    } finally {
      await backend.dispose();
    }
  });

  it("preserves gate_scope_violation reason instead of overwriting with max_tokens_exceeded when gate fails over budget", () => {
    const card: TaskCard = TaskCardSchema.parse({
      schema_version: 1,
      id: "t-scope-over-cap",
      space: "demo",
      parent: null,
      title: "Scope over cap",
      priority: "P2",
      track: "L2",
      workspace_mode: "git_worktree",
      contract_version: 1,
      depends_on: [],
      created_at: "2026-12-05T00:00:00.000Z",
      updated_at: "2026-12-05T00:00:00.000Z",
      contract: {
        goal: "Test scope",
        end: "Scope clean",
        accept_cmd: "echo ok",
        scope: ["src/a.ts"],
        frozen_files: [],
        non_goals: [],
        require_review: true,
        human_accept: false,
        accept_files_hash: "pending-v1",
        deliver: { mode: "merge_main", cmd: null },
      },
      limits: {
        retries_per_stage: 2,
        review_rounds: 2,
        advisor_calls: 1,
        max_tokens: 100_000,
      },
    });
    const counters: StageCounters = {
      stageRetries: 0,
      reviewRounds: 0,
      advisorCalls: 0,
      totalTokens: 150_000,
    };
    const oosReport: GateReport = {
      schema_version: 1,
      run_id: "r1",
      contract_version: 1,
      schema_ok: true,
      scope_ok: false,
      out_of_scope_paths: ["src/components/Sparkline.tsx"],
      frozen_files_changed: [],
      escalated_to_l2: false,
      accept_exit_code: 0,
      accept_duration_ms: 12,
      accept_output: "ok",
      artifacts_ok: true,
      checked_at: "2026-12-05T00:00:00.000Z",
    };

    const oosDecision = evaluateWorkerStageOutcome(
      card,
      {
        run_id: "r1",
        contract_version: 1,
        outcome: "completed",
        input_ref: "HEAD",
        output_ref: "HEAD",
        changed_paths: ["src/components/Sparkline.tsx"],
        accept_result: "pass",
        is_bugfix: false,
        complexity_escalate: false,
      },
      oosReport,
      counters,
    );
    expect(oosDecision.action).toBe("wait_human");
    if (oosDecision.action === "wait_human") {
      expect(oosDecision.gatePassed).toBe(false);
      expect(oosDecision.reason).toContain("gate_scope_violation");
      expect(oosDecision.reason).toContain("Sparkline.tsx");
      expect(oosDecision.breaker.tripped).toBe(true);
    }

    const cleanDecision = evaluateWorkerStageOutcome(
      card,
      {
        run_id: "r1",
        contract_version: 1,
        outcome: "completed",
        input_ref: "HEAD",
        output_ref: "HEAD",
        changed_paths: ["src/a.ts"],
        accept_result: "pass",
        is_bugfix: false,
        complexity_escalate: false,
      },
      { ...oosReport, scope_ok: true, out_of_scope_paths: [] },
      counters,
    );
    expect(cleanDecision.action).toBe("wait_human");
    if (cleanDecision.action === "wait_human") {
      expect(cleanDecision.gatePassed).toBe(true);
      expect(cleanDecision.reason).toBe("max_tokens_exceeded");
    }
  });
});
