import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AcceptVerificationReportSchema,
  PricingConfigSchema,
  RosterConfigSchema,
  RunMetaSchema,
  TaskCardSchema,
  createDefaultBuiltinRosterMetadata,
  type TaskCard,
} from "@kiln/protocol";
import { resolveRosterStageAssignment } from "../../scheduler/index.js";
import { KilnStore, writeYamlAtomic } from "../../store/index.js";
import { readImprovementProposals } from "../improvements.js";
import { computeUsageSnapshot } from "../pending-decisions.js";
import { extractDeterministicTaskRetro } from "../retro-engine.js";
import { parseRetroJsonBlock } from "../retro-format.js";

const tempDirs: string[] = [];
const stores: KilnStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (stores.length > 0) stores.pop()!.close();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Slice A2 & A3: Pricing catalog fallback, reviewer soft avoid & retro sanitize", () => {
  it("A2: computeUsageSnapshot falls back via lookupModelPrice + BUILTIN_MODEL_PRICING when pricing.yaml only has custom routes", () => {
    const pricing = PricingConfigSchema.parse({
      schema_version: 1,
      models: { "group/work": { in: 1, cached: 0.1, out: 5 } },
    });
    const snap = computeUsageSnapshot(
      [
        {
          turn_id: "turn-1",
          task_id: "t-102",
          run_id: "r1",
          stage: "accept",
          agent: "pi",
          model: "gemini-4-carbon-high",
          session_reused: 0,
          input_tokens: 1_000_000,
          cached_input_tokens: 500_000,
          cache_write_tokens: 0,
          output_tokens: 100_000,
          reasoning_tokens: 0,
          provider_cost_usd: null,
          recorded_at: "2026-12-05T00:00:00.000Z",
        },
        {
          turn_id: "turn-2",
          task_id: "t-102",
          run_id: "r2",
          stage: "plan",
          agent: "pi",
          model: "gemini-pro-orchestrator-neon",
          session_reused: 0,
          input_tokens: 1_000_000,
          cached_input_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 100_000,
          reasoning_tokens: 0,
          provider_cost_usd: null,
          recorded_at: "2026-12-05T00:01:00.000Z",
        },
        {
          turn_id: "turn-3",
          task_id: "t-102",
          run_id: "r3",
          stage: "implement",
          agent: "pi",
          model: "unknown-private-model",
          session_reused: 0,
          input_tokens: 1000,
          cached_input_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 100,
          reasoning_tokens: 0,
          provider_cost_usd: null,
          recorded_at: "2026-12-05T00:02:00.000Z",
        },
      ],
      pricing,
    );

    expect(snap.unknownPricingModels).toEqual(["unknown-private-model"]);
    expect(snap.byModel["gemini-4-carbon-high"]?.costUsd).toBeCloseTo(2.05, 4);
    expect(snap.byModel["gemini-pro-orchestrator-neon"]?.costUsd).toBeCloseTo(4.5, 4);
    expect(snap.costUsd).toBeCloseTo(6.55, 4);
  });

  it("A2b & A3c: constructor prototype model does not throw, and parseRetroJsonBlock rejects malformed/cheating AI proposals", () => {
    const pricing = PricingConfigSchema.parse({
      schema_version: 1,
      models: { "group/work": { in: 1, cached: 0.1, out: 5 } },
    });
    const snap = computeUsageSnapshot(
      [
        {
          turn_id: "t-proto",
          task_id: "t-p",
          run_id: "r1",
          stage: "implement",
          agent: "pi",
          model: "custom/constructor",
          session_reused: 0,
          input_tokens: 100,
          cached_input_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 10,
          reasoning_tokens: 0,
          provider_cost_usd: null,
          recorded_at: "2026-12-05T00:00:00.000Z",
        },
      ],
      pricing,
    );
    expect(snap.unknownPricingModels).toEqual(["custom/constructor"]);

    const parsed = parseRetroJsonBlock(
      [
        "```kiln-retro-json",
        JSON.stringify({
          proposals: [
            { target_kind: "bad_kind", title: "Invalid" },
            {
              target_kind: "space_accept_scenario",
              title: "Empty scenarios",
              payload: { scenarios: ["  "] },
            },
            {
              target_kind: "space_default_workflow",
              title: "Downgrade",
              payload: { default_workflow_preset: "quick" },
            },
            {
              target_kind: "space_accept_scenario",
              title: "Singular valid",
              payload: { scenario: "390px modal\nno scroll" },
            },
            {
              target_kind: "space_accept_scenario",
              title: "  Valid\nScenario  ",
              payload: { scenarios: ["Line 1\nLine 2"] },
            },
          ],
        }),
        "```",
      ].join("\n"),
    );
    expect(parsed?.proposals?.length).toBe(2);
    expect(parsed?.proposals?.[0]?.payload.scenario).toBe("390px modal no scroll");
    expect(parsed?.proposals?.[1]?.payload.scenarios).toEqual(["Line 1 Line 2"]);
  });

  it("A3: reviewer soft-avoids accept peer when 3 models exist, keeps cooldown fallback, and never throws in 2-provider setup", () => {
    const baseMeta = createDefaultBuiltinRosterMetadata();
    const roster = RosterConfigSchema.parse({
      schema_version: 2,
      heterogeneous_review: true,
      roster: {
        ...baseMeta,
        main_dev: {
          ...baseMeta.main_dev,
          enabled: true,
          stage: "implement",
          perm: "workspace_write",
          primary: { provider: "codex", model: "gpt-5.4" },
        },
        verifier: {
          ...baseMeta.verifier,
          enabled: true,
          stage: "accept",
          perm: "accept_entry",
          primary: { provider: "claude", model: "claude-opus-4-6" },
        },
        reviewer: {
          ...baseMeta.reviewer,
          enabled: true,
          stage: "review",
          perm: "read_only",
          avoid_same_as: ["implement"],
          primary: { provider: "claude", model: "claude-opus-4-6" },
          fallbacks: [{ provider: "agy", model: "gemini-4-neon" }],
        },
      },
    });

    const threePool = resolveRosterStageAssignment(roster, "review", "reviewer", {
      avoidPeers: [
        { stage: "implement", agent: "codex", model: "gpt-5.4" },
        { stage: "accept", agent: "claude", model: "claude-opus-4-6" },
      ],
    });
    expect(threePool?.agent).toBe("agy");
    expect(threePool?.model).toBe("gemini-4-neon");

    const cooldownFallback = resolveRosterStageAssignment(roster, "review", "reviewer", {
      avoidPeers: [
        { stage: "implement", agent: "codex", model: "gpt-5.4" },
        { stage: "accept", agent: "claude", model: "claude-opus-4-6" },
      ],
      isCoolingDown: (k) => k.agent === "agy" && k.model === "gemini-4-neon",
    });
    expect(cooldownFallback?.agent).toBe("claude");

    const twoPoolRoster = RosterConfigSchema.parse({
      schema_version: 2,
      heterogeneous_review: true,
      roster: {
        ...baseMeta,
        main_dev: {
          ...baseMeta.main_dev,
          enabled: true,
          stage: "implement",
          perm: "workspace_write",
          primary: { provider: "codex", model: "gpt-5.4" },
        },
        reviewer: {
          ...baseMeta.reviewer,
          enabled: true,
          stage: "review",
          perm: "read_only",
          avoid_same_as: ["implement"],
          primary: { provider: "codex", model: "gpt-5.4" },
          fallbacks: [{ provider: "claude", model: "claude-opus-4-6" }],
        },
      },
    });
    const twoPool = resolveRosterStageAssignment(twoPoolRoster, "review", "reviewer", {
      avoidPeers: [
        { stage: "implement", agent: "codex", model: "gpt-5.4" },
        { stage: "accept", agent: "claude", model: "claude-opus-4-6" },
      ],
    });
    expect(twoPool?.agent).toBe("claude");
  });

  it("A3b: extractDeterministicTaskRetro uses clean short scenario titles instead of 900-char error stacks in space proposals", () => {
    const kilnHome = makeTempDir("kiln-slice-a3-retro-");
    const store = new KilnStore({ kilnHome });
    stores.push(store);
    const card: TaskCard = TaskCardSchema.parse({
      schema_version: 1,
      id: "t-retro-clean",
      title: "Clean retro proposal",
      space: "ui-lib",
      priority: "P1",
      track: "L2",
      workspace_mode: "git_worktree",
      parent: null,
      depends_on: [],
      contract_version: 1,
      contract: {
        goal: "G",
        end: "E",
        accept_cmd: "echo ok",
        accept_files_hash: "sha256:x",
        scope: ["src/**"],
        deliver: { mode: "merge_main", cmd: null },
        human_accept: false,
        external_actions: "ask",
      },
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 100000 },
      created_at: "2026-12-05T00:00:00.000Z",
      updated_at: "2026-12-05T00:00:00.000Z",
    });
    store.createTask(card, "# Brief");

    const runDir = "003-accept";
    writeYamlAtomic(
      store.paths.runYaml("t-retro-clean", runDir),
      RunMetaSchema.parse({
        run_id: "run-accept-1",
        task_id: "t-retro-clean",
        stage: "accept",
        role: "verifier",
        round: 1,
        attempt: 1,
        contract_version: 1,
        backend_id: "pi",
        agent: "pi",
        model: "gemini-4-carbon",
        session_ref: { backendId: "pi", sessionId: "s1" },
        cwd: kilnHome,
        started_at: "2026-12-05T00:00:10.000Z",
        ended_at: "2026-12-05T00:01:00.000Z",
        exit_reason: "completed",
      }),
    );
    writeYamlAtomic(
      store.paths.runAcceptReportYaml("t-retro-clean", runDir),
      AcceptVerificationReportSchema.parse({
        schema_version: 1,
        run_id: "run-accept-1",
        contract_version: 1,
        verdict: "fail",
        gate_ok: true,
        entry_kind: "none",
        rejection_reasons: ["scenario_failed"],
        scenarios: [
          {
            name: "窄终端宽度 10 渲染防溢出现场校验: 附加冗余后缀不应泄漏",
            status: "fail",
            note: `Error: E_OVERFLOW\n${"at StackFrame.render (dist/index.js:42:1)\n".repeat(30)}`,
          },
        ],
        evidence_files: [],
        checked_at: "2026-12-05T00:01:00.000Z",
      }),
    );

    extractDeterministicTaskRetro(store, "t-retro-clean");
    const proposals = readImprovementProposals(store);
    const scenProp = proposals.find((p) => p.target_kind === "space_accept_scenario");
    expect(scenProp).toBeDefined();
    expect(scenProp!.payload.scenarios).toEqual(["窄终端宽度 10 渲染防溢出现场校验"]);
    expect(JSON.stringify(scenProp)).not.toContain("StackFrame.render");
  });
});
