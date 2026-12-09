import { describe, expect, it } from "vitest";
import {
  BACKEND_ISOLATION_MODES,
  BACKEND_ISOLATION_STATUSES,
  BackendCapabilitiesSchema,
  BackendIsolationModeSchema,
  BackendIsolationStatusSchema,
  ProviderEntrySchema,
  RunDiagnoseEntrySchema,
  RunMetaSchema,
  type BackendIsolationMode,
  type BackendIsolationStatus,
} from "../index.js";
import * as webExports from "../web.js";

function makeBaseRunDiagnoseEntry() {
  return {
    run_dir: "001-implement",
    run_id: "run-1",
    task_id: "t-1",
    stage: "implement" as const,
    round: 1,
    role: "worker" as const,
    roster_role: "main_dev",
    agent: "pi",
    model: "anthropic/claude-sonnet-4-6",
    contract_version: 1,
    status: "completed" as const,
    session_reused: false,
    session_resume_mode: null,
    handoff_warm_mode: null,
    wall_ms: 1000,
    llm_wait_ms: 700,
    tool_exec_ms: 300,
    llm_wait_ratio: 0.7,
    tool_exec_ratio: 0.3,
    turns: 2,
    total_tool_calls: 3,
    tools_per_turn: 1.5,
    bash_calls: 1,
    bash_ratio: 0.33,
    bash_cat_dump_calls: 0,
    compaction_count: 0,
    compaction_source: "none" as const,
    peak_context_tokens: 15000,
    peak_context_percent: 7.5,
    raw_tokens: 25000,
    effective_tokens: 12000,
    input_tokens: 20000,
    cached_input_tokens: 13000,
    uncached_input_tokens: 7000,
    cache_write_tokens: 0,
    output_tokens: 5000,
    reasoning_tokens: 0,
    cost_usd: 0.05,
    wasted: false,
    failed: false,
    root_cause_tags: [],
  };
}

describe("cross-backend headless isolation protocol contract", () => {
  it("exports isolation mode & status constants and schemas cleanly from index and zero-Zod web entry", () => {
    expect(BACKEND_ISOLATION_MODES).toEqual(["headless_clean", "inherit_host"]);
    expect(BACKEND_ISOLATION_STATUSES).toEqual(["enforced", "partial", "inherited", "unsupported"]);
    expect(webExports.BACKEND_ISOLATION_MODES).toEqual(BACKEND_ISOLATION_MODES);
    expect(webExports.BACKEND_ISOLATION_STATUSES).toEqual(BACKEND_ISOLATION_STATUSES);

    const mode: webExports.BackendIsolationMode =
      BackendIsolationModeSchema.parse("headless_clean");
    const status: webExports.BackendIsolationStatus =
      BackendIsolationStatusSchema.parse("enforced");
    const checkedMode: BackendIsolationMode = mode;
    const checkedStatus: BackendIsolationStatus = status;
    expect(checkedMode).toBe("headless_clean");
    expect(checkedStatus).toBe("enforced");

    expect(BackendIsolationModeSchema.safeParse("clean").success).toBe(false);
    expect(BackendIsolationStatusSchema.safeParse("isolated").success).toBe(false);
  });

  it("supports optional isolation_mode on ProviderEntrySchema while staying strict and backward compatible", () => {
    const legacyProvider = ProviderEntrySchema.parse({
      id: "pi",
      label: "Pi Coding Agent",
      adapter: "pi_rpc",
      command: "pi",
      args: ["--mode", "rpc"],
    });
    expect(legacyProvider.isolation_mode).toBeUndefined();

    const inheritProvider = ProviderEntrySchema.parse({
      id: "pi",
      label: "Pi Coding Agent",
      adapter: "pi_rpc",
      isolation_mode: "inherit_host",
    });
    expect(inheritProvider.isolation_mode).toBe("inherit_host");

    const cleanProvider = ProviderEntrySchema.parse({
      id: "codex",
      label: "Codex CLI",
      adapter: "codex_app_server",
      isolation_mode: "headless_clean",
    });
    expect(cleanProvider.isolation_mode).toBe("headless_clean");

    expect(
      ProviderEntrySchema.safeParse({
        id: "pi",
        label: "Pi",
        adapter: "pi_rpc",
        isolation_mode: "invalid_mode",
      }).success,
    ).toBe(false);

    expect(
      ProviderEntrySchema.safeParse({
        id: "pi",
        label: "Pi",
        adapter: "pi_rpc",
        unknown_field: true,
      }).success,
    ).toBe(false);
  });

  it("supports optional headlessIsolation on BackendCapabilitiesSchema", () => {
    const legacyCaps = BackendCapabilitiesSchema.parse({
      interactiveChat: true,
      approvals: false,
      mcpInjection: false,
      usageCacheBreakdown: true,
      interrupt: true,
    });
    expect(legacyCaps.headlessIsolation).toBeUndefined();

    const isolatedCaps = BackendCapabilitiesSchema.parse({
      interactiveChat: true,
      approvals: false,
      mcpInjection: false,
      usageCacheBreakdown: true,
      interrupt: true,
      headlessIsolation: true,
    });
    expect(isolatedCaps.headlessIsolation).toBe(true);
  });

  it("supports optional isolation_mode and isolation_status on RunMetaSchema (backward compatible with legacy RUN.yaml)", () => {
    const baseRunMeta = {
      run_id: "run-001",
      task_id: "t-105",
      stage: "implement" as const,
      round: 1,
      role: "worker" as const,
      contract_version: 1,
      backend_id: "composite",
      agent: "pi",
      model: "anthropic/claude-sonnet-4-6",
      session_ref: { backendId: "composite", sessionId: "pi:1" },
      started_at: "2026-12-09T00:00:00.000Z",
    };

    const legacy = RunMetaSchema.parse(baseRunMeta);
    expect(legacy.isolation_mode).toBeUndefined();
    expect(legacy.isolation_status).toBeUndefined();

    const withIsolation = RunMetaSchema.parse({
      ...baseRunMeta,
      isolation_mode: "headless_clean",
      isolation_status: "enforced",
    });
    expect(withIsolation.isolation_mode).toBe("headless_clean");
    expect(withIsolation.isolation_status).toBe("enforced");

    expect(
      RunMetaSchema.safeParse({
        ...baseRunMeta,
        isolation_status: "unknown_status",
      }).success,
    ).toBe(false);
  });

  it("supports optional nullable isolation and first_turn_input_tokens fields on RunDiagnoseEntrySchema", () => {
    const legacy = RunDiagnoseEntrySchema.parse(makeBaseRunDiagnoseEntry());
    expect(legacy.isolation_mode).toBeUndefined();
    expect(legacy.isolation_status).toBeUndefined();
    expect(legacy.first_turn_input_tokens).toBeUndefined();

    const nullTelemetry = RunDiagnoseEntrySchema.parse({
      ...makeBaseRunDiagnoseEntry(),
      isolation_mode: null,
      isolation_status: null,
      first_turn_input_tokens: null,
    });
    expect(nullTelemetry.isolation_mode).toBeNull();
    expect(nullTelemetry.isolation_status).toBeNull();
    expect(nullTelemetry.first_turn_input_tokens).toBeNull();

    const populated = RunDiagnoseEntrySchema.parse({
      ...makeBaseRunDiagnoseEntry(),
      isolation_mode: "headless_clean",
      isolation_status: "unsupported",
      first_turn_input_tokens: 18420,
    });
    expect(populated.isolation_mode).toBe("headless_clean");
    expect(populated.isolation_status).toBe("unsupported");
    expect(populated.first_turn_input_tokens).toBe(18420);

    expect(
      RunDiagnoseEntrySchema.safeParse({
        ...makeBaseRunDiagnoseEntry(),
        first_turn_input_tokens: -1,
      }).success,
    ).toBe(false);

    expect(
      RunDiagnoseEntrySchema.safeParse({
        ...makeBaseRunDiagnoseEntry(),
        first_turn_input_tokens: 12.5,
      }).success,
    ).toBe(false);
  });
});
