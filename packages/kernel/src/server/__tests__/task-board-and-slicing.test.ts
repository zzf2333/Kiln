import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MidFlightSubtaskSpecSchema,
  TaskCardSchema,
  buildWorkflowPreset,
  type MidFlightSubtaskSpec,
} from "@kiln/protocol";
import { TaskStateMachine } from "../../state/index.js";
import { KilnStore } from "../../store/index.js";
import { compactPlanForActiveSlice, compactReworkHandoff } from "../handoff-compactor.js";
import { buildHandoffPayload } from "../orchestrator-handoff.js";
import {
  computeSubtaskExecutionWaves,
  validateSubtaskScopePartition,
} from "../subtask-slicing-policy.js";
import {
  appendTaskBoardEntry,
  formatTaskBoardDigestForHandoff,
  readTaskBoardEntries,
  taskBoardPath,
} from "../task-board.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSubtask(
  tempId: string,
  scope: string[],
  dependsOn: string[] = [],
): MidFlightSubtaskSpec {
  return MidFlightSubtaskSpecSchema.parse({
    temp_id: tempId,
    title: `Slice ${tempId}`,
    depends_on_temp_ids: dependsOn,
    contract: { goal: `Goal ${tempId}`, end: `End ${tempId}`, scope },
    brief_markdown: `# ${tempId}\nImplement ${tempId}.`,
  });
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Per-task lightweight append-only #seq board (task-board.ts)", () => {
  it("appends monotonic #seq entries, filters by sinceSeq/limit, and fails closed on invalid data", () => {
    const taskDir = makeTempDir("kiln-task-board-");
    expect(readTaskBoardEntries(taskDir)).toEqual([]);

    const seqs = [
      appendTaskBoardEntry(taskDir, {
        at: "2026-12-08T10:00:00.000Z",
        stage: "plan",
        role: "advisor",
        run_id: "r-1",
        kind: "plan",
        status: "ok",
        summary: "拆分 3 个串行切片并锁定 SDF 算法约束",
        refs: ["PLAN.md#技术取舍"],
      }),
      appendTaskBoardEntry(taskDir, {
        stage: "implement",
        role: "worker",
        run_id: "r-2",
        kind: "implement",
        status: "ok",
        summary: "完成 Slice 1 数据层改动",
        refs: ["src/model.ts"],
      }),
      appendTaskBoardEntry(taskDir, {
        stage: "gate",
        role: "kernel",
        kind: "gate",
        status: "ok",
        summary: "accept_cmd exit 0",
      }),
      appendTaskBoardEntry(taskDir, {
        stage: "accept",
        role: "verifier",
        run_id: "r-4",
        kind: "accept",
        status: "fail",
        summary: "热力图导出高度为 0",
        refs: ["evidence/heatmap.png", "probe:p-2"],
        details: ["expected canvas height > 0, got 0", "fallback scale was NaN"],
      }),
    ].map((e) => e.seq);

    expect(seqs).toEqual([1, 2, 3, 4]);
    expect(fs.existsSync(taskBoardPath(taskDir))).toBe(true);
    const readSeqs = (opts?: { sinceSeq?: number; limit?: number }) =>
      readTaskBoardEntries(taskDir, opts).map((e) => e.seq);
    expect(readSeqs()).toEqual([1, 2, 3, 4]);
    expect(readSeqs({ sinceSeq: 0 })).toEqual([1, 2, 3, 4]);
    expect(readSeqs({ sinceSeq: 2 })).toEqual([3, 4]);
    expect(readSeqs({ limit: 2 })).toEqual([3, 4]);
    expect(readSeqs({ sinceSeq: 1, limit: 2 })).toEqual([2, 3]);
    expect(readSeqs({ limit: 0 })).toEqual([]);

    expect(() =>
      appendTaskBoardEntry(taskDir, { stage: "plan", kind: "plan", status: "ok", summary: "  " }),
    ).toThrow();
    expect(readTaskBoardEntries(taskDir)).toHaveLength(4);

    fs.appendFileSync(taskBoardPath(taskDir), "{broken-json\n", "utf8");
    expect(() => readTaskBoardEntries(taskDir)).toThrow(/Invalid JSON/);
  });

  it("formats crisp #seq digest lines and bounds oversized history to maxChars keeping newest", () => {
    expect(formatTaskBoardDigestForHandoff([])).toBe("");
    const taskDir = makeTempDir("kiln-task-board-fmt-");
    const add = (input: Parameters<typeof appendTaskBoardEntry>[1]) =>
      appendTaskBoardEntry(taskDir, input);
    const entries = [
      add({
        stage: "plan",
        role: "advisor",
        kind: "plan",
        status: "ok",
        summary: "确立串行切片计划",
        refs: ["PLAN.md"],
      }),
      add({
        stage: "implement",
        role: "worker",
        kind: "implement",
        status: "ok",
        summary: "完成基础层实现",
        details: ["modified 8 files"],
      }),
      add({
        stage: "review",
        role: "reviewer",
        kind: "review",
        status: "ok",
        summary: "无 P0/P1 放行",
      }),
      add({
        stage: "accept",
        role: "verifier",
        kind: "accept",
        status: "fail",
        summary: "探针 p-render 断言失败",
        refs: ["evidence/shot.png", "probe:p-render"],
        details: ["expected rgb(24,24,24), received transparent"],
      }),
    ];

    const digest = formatTaskBoardDigestForHandoff([entries[3]!, entries[0]!]);
    expect(digest).toContain("#1 [plan/ok] 确立串行切片计划 (refs: PLAN.md)");
    expect(digest).toContain(
      "#4 [accept/fail] 探针 p-render 断言失败 (refs: evidence/shot.png, probe:p-render)",
    );
    expect(digest.indexOf("#1")).toBeLessThan(digest.indexOf("#4"));

    const bounded = formatTaskBoardDigestForHandoff(entries, {
      maxChars: 130,
      diskPath: taskBoardPath(taskDir),
    });
    expect(bounded.length).toBeLessThanOrEqual(130);
    expect(bounded).toContain("#4 [accept/fail]");
    expect(bounded).toContain("已折叠较早");

    const byCount = formatTaskBoardDigestForHandoff(entries, {
      maxEntries: 2,
      diskPath: taskBoardPath(taskDir),
    });
    expect(byCount).toContain("已折叠较早 2 条记录（#1..#2）");
    expect(byCount).toContain(taskBoardPath(taskDir));
    expect(byCount).toContain("#3 [review/ok]");
    expect(byCount).toContain("#4 [accept/fail]");

    const tiny = formatTaskBoardDigestForHandoff(entries, { maxChars: 40 });
    expect(tiny.length).toBeLessThanOrEqual(40);
    expect(tiny).toContain("#4");
  });
});

describe("Serial & controlled parallel subtask slicing policy (subtask-slicing-policy.ts)", () => {
  it("accepts linear serial chains with overlapping scopes (t-105) and multi-hop transitivity", () => {
    const linear = [
      makeSubtask("s1", ["packages/engine/src/**"], []),
      makeSubtask("s2", ["packages/engine/src/**"], ["s1"]),
      makeSubtask("s3", ["packages/engine/src/**"], ["s2"]),
      makeSubtask("s4", ["packages/engine/src/**"], ["s3"]),
    ];
    const res = validateSubtaskScopePartition(linear, ["packages/engine/src/**"]);
    expect(res.ok).toBe(true);
    expect(res.concurrentScopeConflicts).toEqual([]);
    expect(res.serialOverlaps).toHaveLength(6);
    expect(res.topologicalOrder).toEqual(["s1", "s2", "s3", "s4"]);
    expect(res.waves).toEqual([
      { waveIndex: 0, mode: "serial", tempIds: ["s1"] },
      { waveIndex: 1, mode: "serial", tempIds: ["s2"] },
      { waveIndex: 2, mode: "serial", tempIds: ["s3"] },
      { waveIndex: 3, mode: "serial", tempIds: ["s4"] },
    ]);

    const transitive = [
      makeSubtask("a", ["src/shared.ts"], []),
      makeSubtask("b", ["src/mid.ts"], ["a"]),
      makeSubtask("c", ["src/shared.ts"], ["b"]),
    ];
    const tRes = validateSubtaskScopePartition(transitive, ["src/**"]);
    expect(tRes.ok).toBe(true);
    expect(tRes.serialOverlaps).toEqual([{ upstreamTempId: "a", downstreamTempId: "c" }]);
  });

  it("supports diamond DAGs with disjoint parallel waves and rejects overlapping concurrent siblings", () => {
    const diamond = [
      makeSubtask("setup", ["src/**"], []),
      makeSubtask("ui", ["src/ui/**"], ["setup"]),
      makeSubtask("api", ["src/api/**"], ["setup"]),
      makeSubtask("integrate", ["src/**"], ["ui", "api"]),
    ];
    const dRes = validateSubtaskScopePartition(diamond, ["src/**"]);
    expect(dRes.ok).toBe(true);
    expect(dRes.waves).toEqual([
      { waveIndex: 0, mode: "serial", tempIds: ["setup"] },
      { waveIndex: 1, mode: "parallel", tempIds: ["ui", "api"] },
      { waveIndex: 2, mode: "serial", tempIds: ["integrate"] },
    ]);
    expect(computeSubtaskExecutionWaves(diamond)).toEqual(dRes.waves);

    const directSiblings = [
      makeSubtask("left", ["src/left/**", "src/shared.ts"], []),
      makeSubtask("right", ["src/right/**", "src/shared.ts"], []),
    ];
    const directRes = validateSubtaskScopePartition(directSiblings, ["src/**"]);
    expect(directRes.ok).toBe(false);
    expect(directRes.concurrentScopeConflicts.map((c) => [c.tempIdA, c.tempIdB])).toEqual([
      ["left", "right"],
    ]);

    // Incomparable nodes across different depths (a -> b, independent c overlaps b)
    const crossDepth = [
      makeSubtask("a", ["src/a/**"], []),
      makeSubtask("b", ["src/shared/**"], ["a"]),
      makeSubtask("c", ["src/shared/util.ts"], []),
    ];
    const crossRes = validateSubtaskScopePartition(crossDepth, ["src/**"]);
    expect(crossRes.ok).toBe(false);
    expect(crossRes.concurrentScopeConflicts.map((c) => [c.tempIdA, c.tempIdB])).toEqual([
      ["b", "c"],
    ]);

    // Direct wave computation never puts overlapping siblings in the same parallel wave.
    expect(computeSubtaskExecutionWaves(directSiblings)).toEqual([
      { waveIndex: 0, mode: "serial", tempIds: ["left"] },
      { waveIndex: 1, mode: "serial", tempIds: ["right"] },
    ]);
  });

  it("rejects parent-scope escapes, cycles, self-loops, unknown deps, and empty input", () => {
    const escaped = [
      makeSubtask("ok-slice", ["packages/kernel/src/**"], []),
      makeSubtask("bad-slice", ["apps/web/src/**"], ["ok-slice"]),
    ];
    const escRes = validateSubtaskScopePartition(escaped, ["packages/kernel/src/**"]);
    expect(escRes.ok).toBe(false);
    expect(escRes.outOfParentScopeTempIds).toEqual(["bad-slice"]);

    const cyclic = [
      makeSubtask("a", ["src/a/**"], ["c"]),
      makeSubtask("b", ["src/b/**"], ["a"]),
      makeSubtask("c", ["src/c/**"], ["b"]),
    ];
    expect(validateSubtaskScopePartition(cyclic, ["src/**"]).ok).toBe(false);
    expect(() => computeSubtaskExecutionWaves(cyclic)).toThrow(/cycle/i);

    const selfLoop = [makeSubtask("self", ["src/a/**"], ["self"])];
    expect(validateSubtaskScopePartition(selfLoop, ["src/**"]).ok).toBe(false);
    expect(() => computeSubtaskExecutionWaves(selfLoop)).toThrow();

    const unknownDep = [makeSubtask("x", ["src/a/**"], ["missing"])];
    expect(validateSubtaskScopePartition(unknownDep, ["src/**"]).ok).toBe(false);
    expect(() => computeSubtaskExecutionWaves(unknownDep)).toThrow();

    expect(validateSubtaskScopePartition([], ["src/**"]).ok).toBe(false);
    expect(computeSubtaskExecutionWaves([])).toEqual([]);
  });
});

describe("Algorithm-preserving active-slice compaction & orchestrator handoff integration", () => {
  const multiSlicePlan = [
    "# PLAN: Multi-Layer Canvas Refactor",
    "",
    "## 技术取舍",
    "- 核心渲染采用带符号距离场（SDF_DISTANCE_ALGO）：pixelToField 归一化后执行 smoothstep。",
    "- WebGL 不可用时回退 CPU_FALLBACK_RASTERIZER，禁止静默跳过。",
    "```ts",
    "// # not a heading inside code fence",
    "export const SDF_AA_WIDTH = 0.75;",
    "```",
    "",
    "## 授权裁决",
    "- 严禁修改公共 ExportSurface 签名，内部缓存按 frameId 释放。",
    "",
    "## Slice 1: Data Model (已完成)",
    "SLICE_1_HISTORICAL_DETAIL ".repeat(220),
    "",
    "## Slice 2: SDF Renderer",
    "- 在 src/renderer/sdf.ts 落地 SDF_RENDERER_ACTIVE_STEP 并挂载 AA 边缘平滑。",
    "",
    "## Slice 3: Export Pipeline",
    "SLICE_3_FUTURE_DETAIL ".repeat(220),
  ].join("\n");

  it("preserves 技术取舍/授权裁决 algorithm hints and active slice while folding completed slices", () => {
    const compacted = compactPlanForActiveSlice(multiSlicePlan, {
      activeSlice: "Slice 2",
      completedSlices: ["Slice 1"],
      maxChars: 2_000,
      diskPath: "/tmp/t-105/PLAN.md",
    });

    expect(compacted.length).toBeLessThanOrEqual(2_000);
    expect(compacted).toContain("SDF_DISTANCE_ALGO");
    expect(compacted).toContain("CPU_FALLBACK_RASTERIZER");
    expect(compacted).toContain("SDF_AA_WIDTH = 0.75");
    expect(compacted).toContain("ExportSurface");
    expect(compacted).toContain("SDF_RENDERER_ACTIVE_STEP");
    expect(compacted).not.toContain("SLICE_1_HISTORICAL_DETAIL");
    expect(compacted).not.toContain("SLICE_3_FUTURE_DETAIL");
    expect(compacted).toContain("/tmp/t-105/PLAN.md");

    const rework = compactReworkHandoff({
      planMarkdown: multiSlicePlan,
      decisionsMarkdown: [
        "---",
        "id: dec-1",
        "decider: advisor",
        "contract_version: 1",
        "action: resume",
        "decided_at: 2026-12-08T10:00:00Z",
        "---",
        "保持 SDF_DISTANCE_ALGO 与 CPU_FALLBACK_RASTERIZER 一致。",
      ].join("\n"),
      boardDigest: "#1 [plan/ok] 锁定算法\n#4 [accept/fail] 2x DPR 锯齿 (refs: probe:p-dpr)",
      latestFailureSummary: "FAIL probe:p-dpr expected aaDelta < 0.02, got 0.19",
      activeSlice: "Slice 2",
      completedSlices: ["Slice 1"],
      planDiskPath: "/tmp/t-105/PLAN.md",
      maxChars: 2_800,
    });
    expect(rework.totalChars).toBeLessThanOrEqual(2_800);
    expect(rework.markdown).toContain("SDF_DISTANCE_ALGO");
    expect(rework.markdown).toContain("SDF_RENDERER_ACTIVE_STEP");
    expect(rework.markdown).toContain("#4 [accept/fail]");
    expect(rework.markdown).toContain("probe:p-dpr");
    expect(rework.markdown).not.toContain("SLICE_1_HISTORICAL_DETAIL");

    // Nested ### 技术取舍 & ### Slice 1/2/3 under ## containers must preserve algorithm + active slice
    const nested = [
      "# PLAN",
      "## 方案概述",
      "BG_FILLER ".repeat(80),
      "### 技术取舍",
      "- 采用 SDF_DISTANCE_ALGO 与 CPU_FALLBACK_RASTERIZER。",
      "## 实施切片",
      "### Slice 1 (已完成)",
      "SLICE_1_DETAIL ".repeat(140),
      "### Slice 2: Renderer",
      "- 实现 ACTIVE_SLICE_2_KEY（src/renderer/sdf.ts）。",
      "### Slice 3: Export",
      "SLICE_3_DETAIL ".repeat(140),
      "## Slice 0: Legacy (已完成)",
      "### 技术取舍（旧）",
      "STALE_SLICE_0_NOTE ".repeat(60),
    ].join("\n");
    const nestedOut = compactPlanForActiveSlice(nested, {
      activeSlice: "Slice 2",
      completedSlices: ["Slice 1", "Slice 0"],
      activeScopePaths: ["src/renderer/**"],
      maxChars: 1_500,
      diskPath: "/tmp/nested/PLAN.md",
    });
    expect(nestedOut.length).toBeLessThanOrEqual(1_500);
    expect(nestedOut).toContain("SDF_DISTANCE_ALGO");
    expect(nestedOut).toContain("ACTIVE_SLICE_2_KEY");
    expect(nestedOut).not.toContain("SLICE_1_DETAIL");
    expect(nestedOut).not.toContain("SLICE_3_DETAIL");
    expect(nestedOut).not.toContain("STALE_SLICE_0_NOTE");

    // Small non-sliced plan within budget must stay verbatim even with "(done)" / "[x]" headings.
    const smallPlan = "# Plan\n\n## Step 1: Baseline (done)\nKeep note.\n\n## [x] Setup\nDone.";
    expect(compactPlanForActiveSlice(smallPlan, { maxChars: 24_000 })).toBe(smallPlan);
  });

  it("emits serial slicing prompts, worker tool-hygiene bullets, and #seq board in dynamicTail", () => {
    const home = makeTempDir("kiln-handoff-slicing-");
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
        id: "t-slice-105",
        space: "demo",
        parent: null,
        title: "Large layered canvas refactor",
        priority: "P2",
        track: "L2",
        workspace_mode: "git_worktree",
        workflow: buildWorkflowPreset("full_delivery"),
        contract_version: 1,
        depends_on: [],
        created_at: "2026-12-08T00:00:00.000Z",
        updated_at: "2026-12-08T00:00:00.000Z",
        contract: {
          goal: "Refactor 4 coupled layers",
          end: "All tests pass",
          accept_cmd: "pnpm test",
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
          advisor_calls: 2,
          max_tokens: 5_000_000,
        },
      });
      new TaskStateMachine(store).createTask(card, "# Brief\nRefactor 84 files across 4 layers.");
      fs.writeFileSync(store.paths.planMd(card.id), multiSlicePlan, "utf8");

      const planPayload = buildHandoffPayload({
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
      expect(planPayload.dynamicTail).toContain("> 15 个文件");
      expect(planPayload.dynamicTail).toContain(">= 2 个耦合层级");
      expect(planPayload.dynamicTail).toContain("A → B → C → D");
      expect(planPayload.dynamicTail).toContain("depends_on_temp_ids");
      expect(planPayload.dynamicTail).toContain("允许 `contract.scope` 重叠");
      expect(planPayload.dynamicTail).toContain("零压缩半径");

      const advisePayload = buildHandoffPayload({
        store,
        card,
        runId: "r-advise",
        runDirName: "002-advise",
        stage: "advise",
        round: 1,
        role: "advisor",
        cwd: home,
        mcpEnabled: false,
      });
      expect(advisePayload.dynamicTail).toContain("A → B → C → D");
      expect(advisePayload.dynamicTail).toContain("允许 `contract.scope` 重叠");

      const boardDir = makeTempDir("kiln-handoff-board-");
      const boardEntries = [
        appendTaskBoardEntry(boardDir, {
          stage: "plan",
          role: "advisor",
          kind: "plan",
          status: "ok",
          summary: "拆分 3 个串行切片",
          refs: ["PLAN.md"],
        }),
        appendTaskBoardEntry(boardDir, {
          stage: "accept",
          role: "verifier",
          kind: "accept",
          status: "fail",
          summary: "probe p-sdf 未通过",
          refs: ["evidence/sdf.png"],
        }),
      ];

      const implWithoutBoard = buildHandoffPayload({
        store,
        card,
        runId: "r-impl-1",
        runDirName: "003-implement",
        stage: "implement",
        round: 1,
        role: "worker",
        cwd: home,
        mcpEnabled: true,
        activeSlice: "Slice 2",
        completedSlices: ["Slice 1"],
      });
      const implWithBoard = buildHandoffPayload({
        store,
        card,
        runId: "r-impl-2",
        runDirName: "004-implement",
        stage: "implement",
        round: 2,
        role: "worker",
        cwd: home,
        mcpEnabled: true,
        activeSlice: "Slice 2",
        completedSlices: ["Slice 1"],
        boardEntries,
        boardDiskPath: taskBoardPath(boardDir),
      });

      expect(implWithBoard.stablePrefix).toBe(implWithoutBoard.stablePrefix);
      expect(implWithBoard.stablePrefix).toContain("SDF_DISTANCE_ALGO");
      expect(implWithBoard.stablePrefix).toContain("SDF_RENDERER_ACTIVE_STEP");
      expect(implWithBoard.stablePrefix).not.toContain("SLICE_1_HISTORICAL_DETAIL");

      expect(implWithBoard.dynamicTail).toContain("`read`/`edit`");
      expect(implWithBoard.dynamicTail).toContain("bash cat");
      expect(implWithBoard.dynamicTail).toContain("unmount()");
      expect(implWithBoard.dynamicTail).toContain("process.exit(0)");
      expect(implWithBoard.dynamicTail).toContain("timeout");

      expect(implWithoutBoard.dynamicTail).not.toContain("## 任务消息板 (#seq)");
      expect(implWithBoard.dynamicTail).toContain("## 任务消息板 (#seq)");
      expect(implWithBoard.dynamicTail).toContain("#1 [plan/ok] 拆分 3 个串行切片 (refs: PLAN.md)");
      expect(implWithBoard.dynamicTail).toContain(
        "#2 [accept/fail] probe p-sdf 未通过 (refs: evidence/sdf.png)",
      );
    } finally {
      store.close();
    }
  });
});
