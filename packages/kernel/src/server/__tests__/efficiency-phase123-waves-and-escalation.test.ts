import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunMetaSchema, buildWorkflowPreset, serializeFrontmatterMarkdown } from "@kiln/protocol";
import { computeFrozenSnapshot } from "../../gate/index.js";
import { readYamlOptional, writeFileAtomic } from "../../store/index.js";
import { KilndServer } from "../index.js";
import { readTaskBoardEntries } from "../task-board.js";
import {
  NOOP_DELIVER_STEP,
  findRunDir,
  initGitRepo,
  initSpaceAndConfigs,
  makeWarmMultiBackend,
  mkCard,
  mkTempRoot,
  submitMcpReceipt,
  verifierReceipt,
  waitUntil,
  workerReceipt,
} from "./efficiency-phase123-helpers.js";

const tempDirs: string[] = [];
const servers: KilndServer[] = [];

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Phase 1-3 efficiency integration: subtask waves, auto-escalation & MCP probe hint", () => {
  it("rejects concurrent sibling scope overlap, runs disjoint wave 0 in parallel, and chains serial overlapping waves", async () => {
    const root = mkTempRoot("kiln-eff-p3-", tempDirs);
    const { repoPath } = initGitRepo(root);
    const backend = makeWarmMultiBackend(true);
    let activeWave0 = 0;
    let observedWave0Parallel = false;
    let releaseWave0!: () => void;
    const wave0Barrier = new Promise<void>((r) => {
      releaseWave0 = r;
    });
    let subCSawBothFiles = false;
    let subDSawSubCCommit = false;

    const server = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "eff-p3-wave-secret-0123456789abcde",
      approvalHandler: async (req, ctx) => {
        const wt = path.join(server.store.paths.workspaceDir(ctx.taskId), "worktree");
        const submit = async (md: string) =>
          expect(await submitMcpReceipt(server, backend, ctx.runId, md)).toBe(200);

        if (req.action === "plan_bad_overlap") {
          await submit(
            serializeFrontmatterMarkdown(
              {
                run_id: ctx.runId,
                contract_version: 1,
                outcome: "resolved",
                chosen_approach: "Invalid concurrent overlap",
                decision_kind: "subtask_split",
                spawn_subtasks: [
                  {
                    temp_id: "x1",
                    title: "X1",
                    track: "L1",
                    include_review: false,
                    contract: { goal: "g1", end: "e1", scope: ["src/a.ts"] },
                    brief_markdown: "# X1",
                  },
                  {
                    temp_id: "x2",
                    title: "X2",
                    track: "L1",
                    include_review: false,
                    contract: { goal: "g2", end: "e2", scope: ["src/a.ts"] },
                    brief_markdown: "# X2",
                  },
                ],
              },
              "## 技术取舍\nbad\n## 授权裁决\nbad\n",
            ),
          );
        } else if (req.action === "plan_waves") {
          await submit(
            serializeFrontmatterMarkdown(
              {
                run_id: ctx.runId,
                contract_version: 1,
                outcome: "resolved",
                chosen_approach: "Wave 0 parallel A||B -> Wave 1 serial C -> Wave 2 serial D",
                decision_kind: "subtask_split",
                spawn_subtasks: [
                  {
                    temp_id: "sub-a",
                    title: "Wave0 A",
                    track: "L1",
                    include_review: false,
                    contract: {
                      goal: "Set a=1",
                      end: "a=1",
                      accept_cmd:
                        "node -e \"process.exit(require('fs').readFileSync('src/a.ts','utf8').includes('a = 1') ? 0 : 1)\"",
                      scope: ["src/a.ts"],
                    },
                    brief_markdown: "# A",
                  },
                  {
                    temp_id: "sub-b",
                    title: "Wave0 B",
                    track: "L1",
                    include_review: false,
                    contract: {
                      goal: "Set b=1",
                      end: "b=1",
                      accept_cmd:
                        "node -e \"process.exit(require('fs').readFileSync('src/b.ts','utf8').includes('b = 1') ? 0 : 1)\"",
                      scope: ["src/b.ts"],
                    },
                    brief_markdown: "# B",
                  },
                  {
                    temp_id: "sub-c",
                    title: "Wave1 C",
                    track: "L1",
                    depends_on_temp_ids: ["sub-a", "sub-b"],
                    include_review: false,
                    contract: {
                      goal: "Combine a+b",
                      end: "a=2 and b=2",
                      accept_cmd:
                        "node -e \"process.exit(require('fs').readFileSync('src/a.ts','utf8').includes('a = 2') ? 0 : 1)\"",
                      scope: ["src/a.ts", "src/b.ts"],
                    },
                    brief_markdown: "# C",
                  },
                  {
                    temp_id: "sub-d",
                    title: "Wave2 D",
                    track: "L1",
                    depends_on_temp_ids: ["sub-c"],
                    include_review: false,
                    contract: {
                      goal: "Finalize a=3",
                      end: "a=3",
                      accept_cmd:
                        "node -e \"process.exit(require('fs').readFileSync('src/a.ts','utf8').includes('a = 3') ? 0 : 1)\"",
                      scope: ["src/a.ts"],
                    },
                    brief_markdown: "# D",
                  },
                ],
              },
              "## 技术取舍\nwaves\n## 授权裁决\nwaves\n",
            ),
          );
        } else if (req.action === "child_impl") {
          const title = ctx.card.title;
          const parentRef = execFileSync(
            "git",
            ["-C", wt, "rev-parse", `kiln/${ctx.card.parent}`],
            {
              encoding: "utf8",
            },
          ).trim();
          if (title === "Wave0 A" || title === "Wave0 B") {
            activeWave0 += 1;
            if (activeWave0 >= 2) {
              observedWave0Parallel = true;
              releaseWave0();
            } else {
              await Promise.race([wave0Barrier, new Promise((r) => setTimeout(r, 1_500))]);
            }
            const file = title === "Wave0 A" ? "src/a.ts" : "src/b.ts";
            fs.writeFileSync(
              path.join(wt, file),
              title === "Wave0 A" ? "export const a = 1;\n" : "export const b = 1;\n",
            );
            await submit(workerReceipt(ctx.runId, parentRef, [file]));
            activeWave0 -= 1;
          } else if (title === "Wave1 C") {
            subCSawBothFiles =
              fs.readFileSync(path.join(wt, "src/a.ts"), "utf8").includes("a = 1") &&
              fs.readFileSync(path.join(wt, "src/b.ts"), "utf8").includes("b = 1");
            fs.writeFileSync(path.join(wt, "src/a.ts"), "export const a = 2;\n");
            fs.writeFileSync(path.join(wt, "src/b.ts"), "export const b = 2;\n");
            await submit(workerReceipt(ctx.runId, parentRef, ["src/a.ts", "src/b.ts"]));
          } else if (title === "Wave2 D") {
            subDSawSubCCommit = fs
              .readFileSync(path.join(wt, "src/a.ts"), "utf8")
              .includes("a = 2");
            fs.writeFileSync(path.join(wt, "src/a.ts"), "export const a = 3;\n");
            await submit(workerReceipt(ctx.runId, parentRef, ["src/a.ts"]));
          }
        } else if (req.action === "parent_accept") {
          await submit(verifierReceipt(ctx.runId, "pass"));
        }
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(server);
    server.backendRegistry.register(backend);
    initSpaceAndConfigs(server, repoPath);

    const parentAcceptCmd =
      "node -e \"const fs=require('fs'); process.exit(fs.readFileSync('src/a.ts','utf8').includes('a = 3') && fs.readFileSync('src/b.ts','utf8').includes('b = 2') ? 0 : 1)\"";
    const snap = computeFrozenSnapshot(repoPath, [], parentAcceptCmd);
    const wf = {
      schema_version: 1 as const,
      preset: "custom" as const,
      steps: [
        {
          kind: "agent" as const,
          stage: "plan" as const,
          role: "advisor" as const,
          fresh_context: true,
        },
        {
          kind: "agent" as const,
          stage: "implement" as const,
          role: "worker" as const,
          fresh_context: false,
        },
        { kind: "gate" as const, stage: "verify" as const, check: "full" as const },
        {
          kind: "agent" as const,
          stage: "accept" as const,
          role: "verifier" as const,
          fresh_context: true,
        },
        NOOP_DELIVER_STEP,
      ],
    };

    backend.enqueueScript(
      [
        { kind: "approval", action: "plan_bad_overlap", detail: "bad" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-split-bad", role: "advisor" },
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "plan_waves", detail: "waves" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-split-waves", role: "advisor" },
    );
    for (let i = 0; i < 4; i += 1) {
      backend.enqueueScript(
        [
          { kind: "approval", action: "child_impl", detail: `child-${i}` },
          { kind: "exit", reason: "completed" },
        ],
        { role: "worker" },
      );
    }
    backend.enqueueScript(
      [
        { kind: "approval", action: "parent_accept", detail: "acc" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-split-waves", role: "verifier" },
    );

    for (const [id, goal] of [
      ["t-split-bad", "Bad overlap"],
      ["t-split-waves", "Wave slicing test"],
    ] as const) {
      server.stateMachine.createTask(
        mkCard({
          id,
          workflow: wf,
          goal,
          end: "a=3 and b=2",
          acceptCmd: parentAcceptCmd,
          acceptFilesHash: snap.hash,
          scope: ["src/**"],
        }),
        `# ${id}`,
      );
    }
    await server.start();

    await waitUntil(
      () =>
        server.store.getTaskIndex("t-split-bad")?.status === "waiting" &&
        server.store.getTaskIndex("t-split-waves")?.status === "done",
      "split bad rejected and wave split done",
    );

    const badDec = server.pendingDecisions.get("t-split-bad");
    expect(badDec?.reason).toBe("subtask_split_invalid");
    expect(badDec?.question).toContain("contract.scope 重叠");
    expect(observedWave0Parallel).toBe(true);
    expect(subCSawBothFiles).toBe(true);
    expect(subDSawSubCCommit).toBe(true);

    const parentBoard = readTaskBoardEntries(server.store.paths.taskDir("t-split-waves"));
    const splitEntry = parentBoard.find((e) => e.kind === "decision" && e.summary.includes("裂变"));
    expect(splitEntry?.details?.some((d) => d.includes("Wave 0 [parallel]"))).toBe(true);
    expect(splitEntry?.details?.some((d) => d.includes("Wave 1 [serial]"))).toBe(true);
    expect(splitEntry?.details?.some((d) => d.includes("Wave 2 [serial]"))).toBe(true);
  }, 30_000);

  it("auto-escalates fast_fix -> main_dev on >15 scope files, high bash churn, and injects MCP wb_probe_check hint", async () => {
    const root = mkTempRoot("kiln-eff-p5-", tempDirs);
    const { repoPath, baseCommit } = initGitRepo(root);
    const backend = makeWarmMultiBackend(true);
    const acceptCmd =
      "node -e \"const s=require('fs').readFileSync('src/app.ts','utf8'); process.exit(s.includes('fixed') || s.includes('stage1') ? 0 : 1)\"";
    const snap = computeFrozenSnapshot(repoPath, [], acceptCmd);
    let capturedMcpReworkPrompt = "";

    const server = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "eff-p5-esc-secret-0123456789abcdef",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        const wt = path.join(server.store.paths.workspaceDir(ctx.taskId), "worktree");
        const dirName = findRunDir(server, ctx.taskId, ctx.runId);
        const submit = async (md: string) =>
          expect(await submitMcpReceipt(server, backend, ctx.runId, md)).toBe(200);

        if (req.action === "accept_mcp_fail") {
          writeFileAtomic(
            path.join(server.store.paths.runEvidenceDir(ctx.taskId, dirName), "repro-mcp.mjs"),
            "import fs from 'node:fs'; process.exit(fs.readFileSync('src/app.ts','utf8').includes('fixed') ? 0 : 1);\n",
          );
          await submit(
            verifierReceipt(ctx.runId, "fail", {
              probeFiles: ["evidence/repro-mcp.mjs"],
              note: "Needs fixed in src/app.ts:1",
            }),
          );
        } else if (req.action === "accept_mcp_pass") {
          await submit(verifierReceipt(ctx.runId, "pass"));
        } else {
          if (req.action === "mcp_fix_rework") {
            capturedMcpReworkPrompt = fs.readFileSync(
              server.store.paths.handoffMd(ctx.taskId, dirName),
              "utf8",
            );
          }
          const body =
            req.action === "churn_fail"
              ? "export const v = 'broken';\n"
              : req.action === "mcp_stage1"
                ? "export const v = 'stage1';\n"
                : "export const v = 'fixed';\n";
          fs.writeFileSync(path.join(wt, "src", "app.ts"), body);
          await submit(workerReceipt(ctx.runId, baseCommit, ["src/app.ts"]));
        }
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(server);
    server.backendRegistry.register(backend);
    initSpaceAndConfigs(server, repoPath);

    backend.enqueueScript(
      [
        { kind: "approval", action: "fix_ok", detail: "main-r1" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-esc-files", agent: "codex" },
    );
    const bashTools = Array.from({ length: 82 }, (_, i) => ({
      kind: "tool" as const,
      name: "bash",
      target: `cmd-${i}`,
    }));
    backend.enqueueScript(
      [
        ...bashTools,
        { kind: "approval", action: "churn_fail", detail: "pi-r1" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-esc-churn", agent: "pi" },
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "fix_ok", detail: "codex-r2" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-esc-churn", agent: "codex" },
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "mcp_stage1", detail: "pi-stage1" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-mcp-hint", agent: "pi" },
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "accept_mcp_fail", detail: "acc-fail" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-mcp-hint" &&
        ctx.runSpec.role === "verifier" &&
        !ctx.runSpec.prompt.includes("上轮真实验收失败现场"),
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "mcp_fix_rework", detail: "codex-rework" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-mcp-hint", agent: "codex", role: "worker" },
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "accept_mcp_pass", detail: "acc-pass" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-mcp-hint" &&
        ctx.runSpec.role === "verifier" &&
        ctx.runSpec.prompt.includes("上轮真实验收失败现场"),
    );

    const sixteenFiles = [
      "src/app.ts",
      ...Array.from({ length: 15 }, (_, i) => `src/f${i + 1}.ts`),
    ];
    server.stateMachine.createTask(
      mkCard({
        id: "t-esc-files",
        track: "L1",
        workflow: buildWorkflowPreset("quick"),
        goal: "Fix 16 files",
        end: "src/app.ts fixed",
        acceptCmd,
        acceptFilesHash: snap.hash,
        scope: sixteenFiles,
      }),
      "# 16 Files",
    );
    writeFileAtomic(server.store.paths.planMd("t-esc-files"), "# Plan\nEdit 16 files\n");

    server.stateMachine.createTask(
      mkCard({
        id: "t-esc-churn",
        track: "L1",
        workflow: buildWorkflowPreset("quick"),
        goal: "Fix app.ts",
        end: "src/app.ts fixed",
        acceptCmd,
        acceptFilesHash: snap.hash,
        scope: ["src/**"],
      }),
      "# Churn",
    );
    writeFileAtomic(server.store.paths.planMd("t-esc-churn"), "# Plan\nFix app.ts\n");

    const acceptLoopWf = {
      schema_version: 1 as const,
      preset: "custom" as const,
      steps: [
        {
          kind: "loop" as const,
          max_rounds: 3,
          stuck_threshold: 2,
          steps: [
            {
              kind: "agent" as const,
              stage: "implement" as const,
              role: "worker" as const,
              fresh_context: false,
            },
            { kind: "gate" as const, stage: "verify" as const, check: "full" as const },
            {
              kind: "agent" as const,
              stage: "accept" as const,
              role: "verifier" as const,
              fresh_context: true,
            },
          ],
        },
        NOOP_DELIVER_STEP,
      ],
    };
    server.stateMachine.createTask(
      mkCard({
        id: "t-mcp-hint",
        track: "L2",
        workflow: acceptLoopWf,
        goal: "MCP probe check hint",
        end: "src/app.ts fixed",
        acceptCmd,
        acceptFilesHash: snap.hash,
        scope: ["src/app.ts"],
      }),
      "# MCP Hint",
    );
    writeFileAtomic(server.store.paths.planMd("t-mcp-hint"), "# Plan\nFix app.ts\n");

    await server.start();
    await waitUntil(
      () =>
        server.store.getTaskIndex("t-esc-files")?.status === "done" &&
        server.store.getTaskIndex("t-esc-churn")?.status === "done" &&
        server.store.getTaskIndex("t-mcp-hint")?.status === "done",
      "escalation & mcp hint tasks done",
    );

    const filesRun1 = readYamlOptional(
      server.store.paths.runYaml("t-esc-files", "001-implement"),
      RunMetaSchema,
    );
    expect(filesRun1?.roster_role).toBe("main_dev");
    expect(filesRun1?.escalated_from).toBe("fast_fix");

    const churnRun1 = readYamlOptional(
      server.store.paths.runYaml("t-esc-churn", "001-implement"),
      RunMetaSchema,
    );
    const churnRun2 = readYamlOptional(
      server.store.paths.runYaml("t-esc-churn", "002-implement"),
      RunMetaSchema,
    );
    expect(churnRun1?.roster_role).toBe("fast_fix");
    expect(churnRun2?.roster_role).toBe("main_dev");
    expect(churnRun2?.escalated_from).toBe("fast_fix");

    expect(capturedMcpReworkPrompt).toContain("wb_probe_check({ fast: true })");
    const mcpImpl2 = readYamlOptional(
      server.store.paths.runYaml("t-mcp-hint", "003-implement"),
      RunMetaSchema,
    );
    expect(mcpImpl2?.roster_role).toBe("main_dev");
    expect(mcpImpl2?.escalated_from).toBe("fast_fix");

    const churnBoard = readTaskBoardEntries(server.store.paths.taskDir("t-esc-churn"));
    expect(
      churnBoard.some((e) => e.kind === "decision" && e.summary.includes("fast_fix -> main_dev")),
    ).toBe(true);
  }, 30_000);
});
