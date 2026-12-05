import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskCardSchema, buildWorkflowPreset } from "@kiln/protocol";
import { TaskStateMachine } from "../../state/index.js";
import { KilnStore } from "../../store/index.js";
import { compactHandoffSection, formatDecisionsForHandoff } from "../handoff-compactor.js";
import { buildHandoffMarkdown } from "../orchestrator-handoff.js";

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

describe("Track 2 & Track 3: HANDOFF compaction, plan probes, and wave checkpoints", () => {
  it("preserves small decisions verbatim and compacts long history with disk pointer", () => {
    const small = [
      "---",
      "id: dec-1",
      "decider: advisor",
      "contract_version: 1",
      "action: resume",
      "decided_at: 2026-12-05T00:00:00Z",
      "---",
      "## 裁决",
      "使用方案 A",
    ].join("\n");
    const smallOut = formatDecisionsForHandoff(small);
    expect(smallOut).toContain("[裁决记录 · id=dec-1");
    expect(smallOut).toContain("使用方案 A");
    expect(smallOut).not.toContain("历史裁决摘要");

    const entries = Array.from({ length: 8 }, (_, idx) =>
      [
        "---",
        `id: dec-${idx + 1}`,
        "decider: advisor",
        "contract_version: 1",
        "action: resume",
        `decided_at: 2026-12-05T00:0${idx}:00Z`,
        "---",
        `第 ${idx + 1} 次技术裁决结论 DETAILS_${idx + 1}`,
      ].join("\n"),
    ).join("\n\n");

    const diskPath = "/tmp/demo/decisions.md";
    const compacted = formatDecisionsForHandoff(entries, { diskPath });
    expect(compacted).toContain("[历史裁决摘要 · 已折叠更早 4 条]");
    expect(compacted).toContain("DETAILS_1");
    expect(compacted).toContain(diskPath);
    // Most recent 4 entries remain full
    expect(compacted).toContain("DETAILS_5");
    expect(compacted).toContain("DETAILS_8");
  });

  it("compacts oversized sections while keeping head, tail, and full-text pointer", () => {
    expect(compactHandoffSection("short", 100)).toBe("short");
    const longPlan = `${"HEAD_MARKER ".repeat(300)}\n${"MID_FILLER ".repeat(2000)}\n${"TAIL_MARKER ".repeat(300)}`;
    const compacted = compactHandoffSection(longPlan, 4_000, "/tmp/demo/PLAN.md");
    expect(compacted.length).toBeLessThan(longPlan.length);
    expect(compacted).toContain("HEAD_MARKER");
    expect(compacted).toContain("TAIL_MARKER");
    expect(compacted).toContain("已折叠中间");
    expect(compacted).toContain("/tmp/demo/PLAN.md");
  });

  it("injects read-only plan runtime probe directive, wave checkpoints, and bounded PLAN.md in buildHandoffPayload", () => {
    const home = makeTempDir("kiln-handoff-compact-");
    const store = new KilnStore({ kilnHome: home });
    try {
      store.writeSpace({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: home,
        default_branch: "main",
        copy_untracked: [],
        clone_deps: [],
        freeze_patterns: [],
      });
      const card = TaskCardSchema.parse({
        schema_version: 1,
        id: "t-compact-1",
        space: "demo",
        parent: null,
        title: "Large multi-wave refactor",
        priority: "P2",
        track: "L2",
        workspace_mode: "git_worktree",
        workflow: buildWorkflowPreset("full_delivery"),
        contract_version: 1,
        depends_on: [],
        created_at: "2026-12-05T00:00:00.000Z",
        updated_at: "2026-12-05T00:00:00.000Z",
        contract: {
          goal: "Refactor charts",
          end: "All tests pass",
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
      const sm = new TaskStateMachine(store);
      sm.createTask(card, "# Brief\nRefactor all charts.");
      const giantPlan = `# Plan Header\n${"Wave step content line\n".repeat(2500)}# Plan Footer\n`;
      fs.writeFileSync(store.paths.planMd(card.id), giantPlan, "utf8");

      const planHandoff = buildHandoffMarkdown({
        store,
        card,
        runId: "r-plan",
        runDirName: "001-plan",
        stage: "plan",
        round: 1,
        role: "advisor",
        cwd: home,
        mcpEnabled: false,
      });
      expect(planHandoff).toContain("关键外部假设零写入探针");
      expect(planHandoff).toContain("node -e");

      const implHandoff = buildHandoffMarkdown({
        store,
        card,
        runId: "r-impl",
        runDirName: "002-implement",
        stage: "implement",
        round: 1,
        role: "worker",
        cwd: home,
        mcpEnabled: false,
      });
      expect(implHandoff).toContain("多步/多 Wave 增量自检");
      expect(implHandoff).toContain("# Plan Header");
      expect(implHandoff).toContain("# Plan Footer");
      expect(implHandoff).toContain(store.paths.planMd(card.id));
      expect(implHandoff.length).toBeLessThan(giantPlan.length);
    } finally {
      store.close();
    }
  });
});
