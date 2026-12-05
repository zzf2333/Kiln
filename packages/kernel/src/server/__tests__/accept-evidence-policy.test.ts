import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcceptVerificationReportSchema,
  SpaceConfigSchema,
  TaskCardSchema,
  UpsertSpaceRequestSchema,
  VerifierReceiptFrontmatterSchema,
} from "@kiln/protocol";
import { KilnStore } from "../../store/index.js";
import { buildAcceptFailureDeltaSummary, buildUpsertedSpaceConfig } from "../accept-guidance.js";
import { validateVerifierEvidenceGate } from "../index.js";
import { buildHandoffPayload } from "../orchestrator-handoff.js";

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const tempDirs: string[] = [];
const stores: KilnStore[] = [];

afterEach(() => {
  for (const st of stores.splice(0, stores.length)) {
    st.close();
  }
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function makeBaseCard(overrides: Record<string, unknown> = {}) {
  return TaskCardSchema.parse({
    schema_version: 1,
    id: "t-ev-policy",
    title: "Evidence Policy Task",
    space: "local",
    priority: "P1",
    track: "L2",
    workspace_mode: "git_worktree",
    parent: null,
    depends_on: [],
    contract_version: 1,
    contract: {
      goal: "Verify decoupled evidence_policy gate and HANDOFF",
      end: "Visual evidence validated cleanly",
      accept_cmd: "pnpm test",
      accept_files_hash: `sha256:${"a".repeat(64)}`,
      scope: ["src/**"],
      deliver: { mode: "merge_main", cmd: null },
      human_accept: false,
      external_actions: "ask",
      ...overrides,
    },
    limits: {
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 1,
      max_tokens: 150_000,
    },
    created_at: "2026-12-05T12:00:00Z",
    updated_at: "2026-12-05T12:00:00Z",
  });
}

describe("Slice 1: decoupled AcceptEvidencePolicy for CLI/TUI visual & artifact evidence", () => {
  it("enforces visual min_images for CLI/TUI tasks when evidence_policy.kind='visual' and passes once valid PNGs exist", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-evpol-"));
    tempDirs.push(tmp);
    const evDir = path.join(tmp, "evidence");
    fs.mkdirSync(evDir, { recursive: true });
    const startedAt = new Date(Date.now() - 5_000).toISOString();

    const policy = { kind: "visual" as const, min_images: 2, source: "tui_or_render" as const };
    const receiptEmpty = VerifierReceiptFrontmatterSchema.parse({
      run_id: "r-acc-1",
      contract_version: 1,
      verified_ref: "HEAD",
      verdict: "pass",
      entry_mode: "cli",
      passed_scenarios: 1,
      failed_scenarios: 0,
      evidence_files: [],
    });

    const blockedEmpty = validateVerifierEvidenceGate({
      runId: "r-acc-1",
      contractVersion: 1,
      runStartedAtIso: startedAt,
      evidenceDir: evDir,
      acceptEntry: { kind: "none" },
      evidencePolicy: policy,
      receipt: receiptEmpty,
      workspaceMutated: false,
      services: [],
      traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
    });
    expect(blockedEmpty.verdict).toBe("blocked");
    expect(blockedEmpty.gate_ok).toBe(false);
    expect(blockedEmpty.rejection_reasons).toContain("missing_visual_evidence");
    expect(blockedEmpty.evidence_policy).toEqual(policy);

    fs.writeFileSync(path.join(evDir, "kitty-frame.png"), VALID_PNG_BYTES);
    const receiptOne = VerifierReceiptFrontmatterSchema.parse({
      ...receiptEmpty,
      evidence_files: ["evidence/kitty-frame.png"],
    });
    const blockedOne = validateVerifierEvidenceGate({
      runId: "r-acc-1",
      contractVersion: 1,
      runStartedAtIso: startedAt,
      evidenceDir: evDir,
      acceptEntry: { kind: "none" },
      evidencePolicy: policy,
      receipt: receiptOne,
      workspaceMutated: false,
      services: [],
      traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
    });
    expect(blockedOne.verdict).toBe("blocked");
    expect(blockedOne.rejection_reasons).toContain("missing_visual_evidence");

    fs.writeFileSync(path.join(evDir, "char-frame.png"), VALID_PNG_BYTES);
    const receiptTwo = VerifierReceiptFrontmatterSchema.parse({
      ...receiptEmpty,
      evidence_files: ["evidence/kitty-frame.png", "evidence/char-frame.png"],
    });
    const passed = validateVerifierEvidenceGate({
      runId: "r-acc-1",
      contractVersion: 1,
      runStartedAtIso: startedAt,
      evidenceDir: evDir,
      acceptEntry: { kind: "none" },
      evidencePolicy: policy,
      receipt: receiptTwo,
      workspaceMutated: false,
      services: [],
      traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
    });
    expect(passed.verdict).toBe("pass");
    expect(passed.gate_ok).toBe(true);
    expect(passed.rejection_reasons).toEqual([]);
    expect(passed.evidence_files.filter((ev) => ev.valid && ev.kind === "image")).toHaveLength(2);
  });

  it("enforces artifacts min_files and keeps legacy browser/desktop/cli defaults unchanged", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-evart-"));
    tempDirs.push(tmp);
    const evDir = path.join(tmp, "evidence");
    fs.mkdirSync(evDir, { recursive: true });
    const startedAt = new Date(Date.now() - 5_000).toISOString();

    const baseReceipt = VerifierReceiptFrontmatterSchema.parse({
      run_id: "r-acc-2",
      contract_version: 1,
      verified_ref: "HEAD",
      verdict: "pass",
      entry_mode: "cli",
      passed_scenarios: 1,
      failed_scenarios: 0,
      evidence_files: [],
    });

    const missingArt = validateVerifierEvidenceGate({
      runId: "r-acc-2",
      contractVersion: 1,
      runStartedAtIso: startedAt,
      evidenceDir: evDir,
      acceptEntry: { kind: "none" },
      evidencePolicy: { kind: "artifacts", min_files: 1 },
      receipt: baseReceipt,
      workspaceMutated: false,
      services: [],
      traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
    });
    expect(missingArt.verdict).toBe("blocked");
    expect(missingArt.rejection_reasons).toContain("missing_evidence_artifacts");

    fs.writeFileSync(path.join(evDir, "run.log"), "ok\n");
    const passedArt = validateVerifierEvidenceGate({
      runId: "r-acc-2",
      contractVersion: 1,
      runStartedAtIso: startedAt,
      evidenceDir: evDir,
      acceptEntry: { kind: "none" },
      evidencePolicy: { kind: "artifacts", min_files: 1 },
      receipt: VerifierReceiptFrontmatterSchema.parse({
        ...baseReceipt,
        evidence_files: ["evidence/run.log"],
      }),
      workspaceMutated: false,
      services: [],
      traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
    });
    expect(passedArt.verdict).toBe("pass");
    expect(passedArt.gate_ok).toBe(true);

    // Legacy fallback: cli without explicit policy passes with []
    const legacyCli = validateVerifierEvidenceGate({
      runId: "r-acc-3",
      contractVersion: 1,
      runStartedAtIso: startedAt,
      evidenceDir: evDir,
      acceptEntry: { kind: "none" },
      receipt: baseReceipt,
      workspaceMutated: false,
      services: [],
      traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
    });
    expect(legacyCli.verdict).toBe("pass");
    expect(legacyCli.evidence_policy).toEqual({ kind: "none" });
  });

  it("guides verifier HANDOFF to emit screenshots for CLI tasks with tui_or_render visual policy", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-hdoff-"));
    tempDirs.push(home);
    const store = new KilnStore({ kilnHome: home });
    stores.push(store);

    const card = makeBaseCard({
      evidence_policy: { kind: "visual", min_images: 2, source: "tui_or_render" },
    });
    const handoff = buildHandoffPayload({
      store,
      card,
      runId: "run-acc-1",
      runDirName: "003-accept",
      stage: "accept",
      round: 1,
      role: "verifier",
      cwd: home,
      inputRef: "HEAD",
      mcpEnabled: false,
    });

    expect(handoff.fullMarkdown).toContain("evidence/scenario-1.png");
    expect(handoff.fullMarkdown).toContain("至少 2 张有效 PNG/JPEG/WebP");
    expect(handoff.fullMarkdown).not.toContain("CLI 任务默认无需截图");
  });

  it("deduplicates normalized aliases and symlinks against min_images >= 2", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-evdup-"));
    tempDirs.push(tmp);
    const evDir = path.join(tmp, "evidence");
    fs.mkdirSync(evDir, { recursive: true });
    const startedAt = new Date(Date.now() - 5_000).toISOString();

    const realShot = path.join(evDir, "shot.png");
    fs.writeFileSync(realShot, VALID_PNG_BYTES);
    fs.symlinkSync(realShot, path.join(evDir, "alias-shot.png"));

    const receiptAliases = VerifierReceiptFrontmatterSchema.parse({
      run_id: "r-acc-dup",
      contract_version: 1,
      verified_ref: "HEAD",
      verdict: "pass",
      entry_mode: "cli",
      passed_scenarios: 1,
      failed_scenarios: 0,
      evidence_files: ["evidence/shot.png", "./evidence/shot.png"],
      scenarios: [
        {
          name: "Screen",
          status: "pass",
          evidence_files: ["shot.png", "evidence/alias-shot.png"],
        },
      ],
    });

    const blocked = validateVerifierEvidenceGate({
      runId: "r-acc-dup",
      contractVersion: 1,
      runStartedAtIso: startedAt,
      evidenceDir: evDir,
      acceptEntry: { kind: "none" },
      evidencePolicy: { kind: "visual", min_images: 2, source: "tui_or_render" },
      receipt: receiptAliases,
      workspaceMutated: false,
      services: [],
      traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
    });

    expect(blocked.verdict).toBe("blocked");
    expect(blocked.gate_ok).toBe(false);
    expect(blocked.rejection_reasons).toContain("missing_visual_evidence");
    expect(blocked.evidence_files).toHaveLength(1);
    expect(blocked.evidence_files[0]?.rel_path).toBe("shot.png");
  });

  it("preserves server-managed SpaceConfig fields on upsert unless explicitly cleared, and prints policy hint on 0-invalid blocked delta", () => {
    const existing = SpaceConfigSchema.parse({
      schema_version: 1,
      id: "ink-hud",
      name: "ink-hud",
      repo_path: "/tmp/ink-hud",
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
      accept_entry: { kind: "cli_binary", entry_hint: "pnpm demo", required_capability: "cli" },
      evidence_policy: { kind: "visual", min_images: 2, source: "tui_or_render" },
      intake_checklist: ["Check terminal width"],
      accept_scenarios: ["Quant screenshot"],
      default_workflow_preset: "full_delivery",
    });

    const pinBody = UpsertSpaceRequestSchema.parse({
      name: "ink-hud",
      repo_path: "/tmp/ink-hud",
      pinned: true,
    });
    const preserved = buildUpsertedSpaceConfig("ink-hud", "/tmp/ink-hud", pinBody, existing);
    expect(preserved.evidence_policy).toEqual(existing.evidence_policy);
    expect(preserved.accept_entry).toEqual(existing.accept_entry);
    expect(preserved.intake_checklist).toEqual(existing.intake_checklist);
    expect(preserved.pinned).toBe(true);

    const clearedBody = UpsertSpaceRequestSchema.parse({
      name: "ink-hud",
      repo_path: "/tmp/ink-hud",
      accept_entry: { kind: "none" },
      evidence_policy: { kind: "none" },
    });
    const cleared = buildUpsertedSpaceConfig("ink-hud", "/tmp/ink-hud", clearedBody, existing);
    expect(cleared.accept_entry).toEqual({ kind: "none" });
    expect(cleared.evidence_policy).toEqual({ kind: "none" });

    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-delta-"));
    tempDirs.push(home);
    const store = new KilnStore({ kilnHome: home });
    stores.push(store);

    const blockedReport = AcceptVerificationReportSchema.parse({
      schema_version: 1,
      run_id: "r-acc-0",
      contract_version: 1,
      checked_at: "2026-12-05T12:00:00Z",
      entry_kind: "none",
      entry_mode: "cli",
      evidence_policy: { kind: "visual", min_images: 2, source: "tui_or_render" },
      verdict: "blocked",
      gate_ok: false,
      rejection_reasons: ["missing_visual_evidence"],
      services: [],
      traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
      evidence_files: [],
      scenarios: [],
    });
    const summary = buildAcceptFailureDeltaSummary({
      store,
      taskId: "t-delta",
      runDirName: "002-accept",
      runId: "r-acc-0",
      hasReceipt: false,
      acceptReport: blockedReport,
      outImagePaths: [],
    });
    expect(summary).toContain("要求至少 2 张有效视觉截图");
  });
});
