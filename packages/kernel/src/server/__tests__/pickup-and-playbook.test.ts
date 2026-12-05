import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InspectSpaceResponseSchema,
  RunMetaSchema,
  SpaceConfigSchema,
  TaskCardSchema,
  type RunEvent,
  type TaskCard,
} from "@kiln/protocol";
import { KilnStore } from "../../store/index.js";
import { KilndServer } from "../index.js";
import { buildHandoffPayload } from "../orchestrator-handoff.js";
import {
  buildDerivedPickupSummary,
  detectSuggestedVerifierPlaybookPath,
  resolveVerifierPlaybookSection,
} from "../pickup-context.js";

const tempDirs: string[] = [];
const servers: KilndServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(name = "repo"): { repoPath: string; baseCommit: string } {
  const root = makeTempDir(`kiln-pickup-${name}-`);
  const repoPath = path.join(root, name);
  fs.mkdirSync(repoPath, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoPath });
  execFileSync("git", ["config", "user.email", "test@kiln.local"], { cwd: repoPath });
  execFileSync("git", ["config", "user.name", "Kiln Test"], { cwd: repoPath });
  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoPath, "src", "index.ts"), "export const x = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoPath });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoPath });
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoPath,
    encoding: "utf8",
  }).trim();
  return { repoPath, baseCommit };
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.orchestrator.stop().catch(() => {});
    await s.stop().catch(() => {});
  }
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Option A: verifier_playbook_path & derived pickup context", () => {
  it("auto-detects .agents/skills/verify-*/SKILL.md and scripts/smoke.sh while rejecting symlink/path escapes", () => {
    const { repoPath } = initGitRepo("detect");
    expect(detectSuggestedVerifierPlaybookPath(repoPath)).toBeUndefined();

    fs.mkdirSync(path.join(repoPath, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(repoPath, "scripts", "smoke.sh"), "#!/usr/bin/env bash\necho ok\n");
    expect(detectSuggestedVerifierPlaybookPath(repoPath)).toBe("scripts/smoke.sh");

    const skillDir = path.join(repoPath, ".agents", "skills", "verify-app");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Verify App\n1. Run smoke\n");
    expect(detectSuggestedVerifierPlaybookPath(repoPath)).toBe(
      ".agents/skills/verify-app/SKILL.md",
    );

    const outsideFile = path.join(makeTempDir("kiln-outside-"), "secret.md");
    fs.writeFileSync(outsideFile, "SECRET");
    fs.symlinkSync(outsideFile, path.join(repoPath, "VERIFY.md"));
    const spaceEscape = SpaceConfigSchema.parse({
      schema_version: 1,
      id: "demo",
      name: "Demo",
      repo_path: repoPath,
      verifier_playbook_path: "VERIFY.md",
    });
    expect(
      resolveVerifierPlaybookSection({ cwd: repoPath, space: spaceEscape, stage: "accept" }),
    ).toBe("");
    expect(
      resolveVerifierPlaybookSection({
        cwd: repoPath,
        space: { ...spaceEscape, verifier_playbook_path: "../etc/passwd" },
        stage: "accept",
      }),
    ).toBe("");
    expect(
      resolveVerifierPlaybookSection({
        cwd: repoPath,
        space: { ...spaceEscape, verifier_playbook_path: outsideFile },
        stage: "accept",
      }),
    ).toBe("");

    const spaceValid = {
      ...spaceEscape,
      verifier_playbook_path: ".agents/skills/verify-app/SKILL.md",
    };
    const planPointer = resolveVerifierPlaybookSection({
      cwd: repoPath,
      space: spaceValid,
      stage: "plan",
    });
    expect(planPointer).toContain("项目级真实验收剧本指针");
    expect(planPointer).toContain(".agents/skills/verify-app/SKILL.md");

    const acceptBody = resolveVerifierPlaybookSection({
      cwd: repoPath,
      space: spaceValid,
      stage: "accept",
    });
    expect(acceptBody).toContain("## 项目级真实验收剧本 (.agents/skills/verify-app/SKILL.md)");
    expect(acceptBody).toContain("# Verify App");
  });

  it("persists verifier_playbook_path via PUT /api/spaces/:id and returns suggestion on POST /api/spaces/inspect", async () => {
    const kilnHome = makeTempDir("kiln-space-playbook-");
    const { repoPath } = initGitRepo("api");
    const skillDir = path.join(repoPath, ".agents", "skills", "verify-cli");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Verify CLI\nRun cli --help\n");

    const server = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: false,
      tokenSecret: "pickup-playbook-secret-0123456789abcd",
    });
    servers.push(server);
    await server.start();

    const inspectRes = await server.app.request(
      new Request("http://127.0.0.1/api/spaces/inspect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: repoPath }),
      }),
    );
    expect(inspectRes.status).toBe(200);
    const inspected = InspectSpaceResponseSchema.parse(await inspectRes.json());
    expect(inspected.suggested_verifier_playbook_path).toBe(".agents/skills/verify-cli/SKILL.md");

    const putRes = await server.app.request(
      new Request("http://127.0.0.1/api/spaces/demo", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Demo",
          repo_path: repoPath,
          verifier_playbook_path: ".agents/skills/verify-cli/SKILL.md",
        }),
      }),
    );
    expect(putRes.status).toBe(201);
    const saved = server.store.readSpace("demo");
    expect(saved?.verifier_playbook_path).toBe(".agents/skills/verify-cli/SKILL.md");
  });

  it("derives real-time Git diff/status and hung-tool blockers for rework without stale snapshot files", async () => {
    const home = makeTempDir("kiln-pickup-derived-");
    const { repoPath, baseCommit } = initGitRepo("derived");
    const store = new KilnStore({ kilnHome: home });
    try {
      const skillDir = path.join(repoPath, ".agents", "skills", "verify-ui");
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# UI Playbook\nCheck dark & light.\n");
      execFileSync("git", ["add", ".agents"], { cwd: repoPath });
      execFileSync("git", ["commit", "-m", "add verify skill"], { cwd: repoPath });

      store.writeSpace({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repoPath,
        default_branch: "main",
        copy_untracked: [],
        clone_deps: [],
        freeze_patterns: [],
        verifier_playbook_path: ".agents/skills/verify-ui/SKILL.md",
      });

      const card: TaskCard = TaskCardSchema.parse({
        schema_version: 1,
        id: "t-pickup-1",
        space: "demo",
        parent: null,
        title: "Pickup demo",
        priority: "P2",
        track: "L2",
        workspace_mode: "git_worktree",
        contract_version: 1,
        depends_on: [],
        created_at: "2026-12-05T00:00:00.000Z",
        updated_at: "2026-12-05T00:00:00.000Z",
        contract: {
          goal: "Ship UI",
          end: "Clean tests",
          accept_cmd: "npm test",
          scope: ["src/**"],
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
          max_tokens: 5_000_000,
        },
      });

      // Round 1 fresh implement returns null (keeps Layer 0-2 cache untouched and adds zero noise)
      const round1Pickup = await buildDerivedPickupSummary({
        store,
        card,
        cwd: repoPath,
        stage: "implement",
        round: 1,
        priorRuns: [],
        baseRef: baseCommit,
      });
      expect(round1Pickup).toBeNull();

      // Seed a prior stalled implement run + actual worktree commit & dirty file
      const runDirName = "001-implement";
      const runMeta = RunMetaSchema.parse({
        schema_version: 1,
        run_id: "run-1",
        task_id: card.id,
        stage: "implement",
        round: 1,
        role: "worker",
        contract_version: 1,
        backend_id: "fake",
        agent: "pi",
        model: "m1",
        cwd: repoPath,
        session_ref: { backendId: "fake", sessionId: "s-1" },
        started_at: "2026-12-05T00:01:00.000Z",
      });
      const events: RunEvent[] = [
        {
          kind: "tool",
          at: "2026-12-05T00:01:05.000Z",
          name: "bash",
          target: "npx vitest run test/infinite.test.tsx",
          phase: "start",
        },
        {
          kind: "stall_warning",
          at: "2026-12-05T00:04:05.000Z",
          phase: "aborted",
          silentSec: 180,
          probeAlive: true,
          action: "invoke_advisor",
          detail:
            "Hard stall timeout reached after 180s silence (hung tool: bash: npx vitest run test/infinite.test.tsx)",
        },
      ];
      for (const ev of events) {
        store.recordRunEvent(card.id, runDirName, ev);
      }

      fs.writeFileSync(path.join(repoPath, "src", "wave1.ts"), "export const w1 = 1;\n");
      execFileSync("git", ["add", "src/wave1.ts"], { cwd: repoPath });
      execFileSync("git", ["commit", "-m", "wave 1"], { cwd: repoPath });
      fs.writeFileSync(path.join(repoPath, "src", "wip.ts"), "export const wip = true;\n");

      const derived = await buildDerivedPickupSummary({
        store,
        card,
        cwd: repoPath,
        stage: "implement",
        round: 1,
        priorRuns: [{ dirName: runDirName, meta: runMeta }],
        baseRef: baseCommit,
      });
      expect(derived).toContain("src/wave1.ts");
      expect(derived).toContain("src/wip.ts");
      expect(derived).toContain("npx vitest run test/infinite.test.tsx");

      // Rollback/cleanup on disk immediately reflects in next derived call (no stale snapshot drift)
      fs.rmSync(path.join(repoPath, "src", "wip.ts"));
      const afterCleanup = await buildDerivedPickupSummary({
        store,
        card,
        cwd: repoPath,
        stage: "implement",
        round: 1,
        priorRuns: [{ dirName: runDirName, meta: runMeta }],
        baseRef: baseCommit,
      });
      expect(afterCleanup).not.toContain("src/wip.ts");

      // Injected strictly into Layer 3 dynamicTail so Layer 0-2 stablePrefix stays byte-identical
      const pNoPickup = buildHandoffPayload({
        store,
        card,
        runId: "run-2",
        runDirName: "002-implement",
        stage: "implement",
        round: 2,
        role: "worker",
        cwd: repoPath,
        inputRef: baseCommit,
        mcpEnabled: false,
      });
      const pWithPickup = buildHandoffPayload({
        store,
        card,
        runId: "run-2",
        runDirName: "002-implement",
        stage: "implement",
        round: 2,
        role: "worker",
        cwd: repoPath,
        inputRef: baseCommit,
        mcpEnabled: false,
        derivedPickupSummary: derived,
      });
      expect(pWithPickup.stablePrefix).toBe(pNoPickup.stablePrefix);
      expect(pWithPickup.dynamicTail).toContain("## 接棒现场事实（内核实时推导）");
      expect(pWithPickup.dynamicTail).toContain("npx vitest run test/infinite.test.tsx");

      const acceptHandoff = buildHandoffPayload({
        store,
        card,
        runId: "run-3",
        runDirName: "003-accept",
        stage: "accept",
        round: 1,
        role: "verifier",
        cwd: repoPath,
        inputRef: "HEAD",
        mcpEnabled: false,
      });
      expect(acceptHandoff.dynamicTail).toContain(
        "## 项目级真实验收剧本 (.agents/skills/verify-ui/SKILL.md)",
      );
      expect(acceptHandoff.dynamicTail).toContain("# UI Playbook");
    } finally {
      store.close();
    }
  });

  it("preserves nested parentheses inside hung tool command fingerprints", async () => {
    const home = makeTempDir("kiln-pickup-parens-");
    const { repoPath, baseCommit } = initGitRepo("parens");
    const store = new KilnStore({ kilnHome: home });
    try {
      const card: TaskCard = TaskCardSchema.parse({
        schema_version: 1,
        id: "t-pickup-parens",
        space: "demo",
        parent: null,
        title: "Pickup parens regression",
        priority: "P2",
        track: "L1",
        workspace_mode: "git_worktree",
        contract_version: 1,
        depends_on: [],
        created_at: "2026-12-05T00:00:00.000Z",
        updated_at: "2026-12-05T00:00:00.000Z",
        contract: {
          goal: "Fix parens extraction",
          end: "Clean tests",
          accept_cmd: "npm test",
          scope: ["src/**"],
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
          max_tokens: 5_000_000,
        },
      });

      const runDirName = "001-implement";
      const runMeta = RunMetaSchema.parse({
        schema_version: 1,
        run_id: "run-parens-1",
        task_id: card.id,
        stage: "implement",
        round: 1,
        role: "worker",
        contract_version: 1,
        backend_id: "fake",
        agent: "pi",
        model: "m1",
        cwd: repoPath,
        session_ref: { backendId: "fake", sessionId: "s-parens" },
        started_at: "2026-12-05T00:01:00.000Z",
      });
      store.recordRunEvent(card.id, runDirName, {
        kind: "stall_warning",
        at: "2026-12-05T00:01:23.000Z",
        phase: "aborted",
        silentSec: 23,
        probeAlive: true,
        action: "invoke_advisor",
        detail:
          'Hard stall timeout reached after 23s silence (hung tool: bash: node -e "setTimeout(()=>{}, 90000)")',
      });

      const derived = await buildDerivedPickupSummary({
        store,
        card,
        cwd: repoPath,
        stage: "implement",
        round: 2,
        priorRuns: [{ dirName: runDirName, meta: runMeta }],
        baseRef: baseCommit,
      });
      expect(derived).toContain('bash: node -e "setTimeout(()=>{}, 90000)"');
    } finally {
      store.close();
    }
  });
});
