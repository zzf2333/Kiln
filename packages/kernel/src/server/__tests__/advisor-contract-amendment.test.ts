import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  serializeFrontmatterMarkdown,
  type AutonomyMode,
  type WorkspaceMode,
} from "@kiln/protocol";
import { computeFrozenSnapshot } from "../../gate/index.js";
import { KilndServer } from "../index.js";
import { resolveWorkerDropboxReceiptPath } from "../receipt-dropbox.js";
import { readTaskBoardEntries } from "../task-board.js";
import {
  createAmendmentTaskCard,
  findRunDir,
  initBlockRendererRepo,
  makeMockAmendmentBackend,
  setupSpaceAndWorkflows,
  waitUntil,
} from "./advisor-contract-amendment-helpers.js";

describe("Bounded Mid-Flight Advisor Contract / Test-Scope Amendment E2E", () => {
  const roots: string[] = [];
  const servers: KilndServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop();
    while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
  });

  it("executes S2 BlockRenderer amendment end-to-end: bumps v1->v2, expands scope, survives sqlite rebuild, passes implement gate, and feeds review", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-amend-e2e-"));
    roots.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    initBlockRendererRepo(repoPath);

    let server!: KilndServer;
    let workerCall = 0;
    let advisorHandoff = "";
    let workerV2Handoff = "";
    let reviewV2Handoff = "";

    const backend = makeMockAmendmentBackend(({ taskId, role, runId, cwd, prompt }) => {
      const card = server.store.readTaskCard(taskId);
      const runDir = findRunDir(server, taskId, runId);
      const rPath = server.store.paths.receiptMd(taskId, runDir);

      if (role === "worker") {
        workerCall += 1;
        if (workerCall === 1) {
          fs.writeFileSync(
            path.join(cwd, "src", "core", "block.mjs"),
            `export function renderBlock() { return { glyph: "▀", bg: null }; }\n`,
            "utf8",
          );
          fs.writeFileSync(
            resolveWorkerDropboxReceiptPath(server.store, runId),
            serializeFrontmatterMarkdown(
              {
                run_id: runId,
                contract_version: card.contract_version,
                outcome: "need_decision",
                category: "technical_ambiguity",
                input_ref: "HEAD",
                output_ref: "HEAD",
                changed_paths: ["src/core/block.mjs"],
                accept_result: "fail",
                is_bugfix: false,
                complexity_escalate: false,
                question:
                  "Legacy out-of-scope test/core/block.test.mjs asserts inverted '▄' + bg='black', contradicting transparent zero-black BRIEF.",
              },
              "## 改动说明\n实现透明渲染。\n\n## 验证命令与真实输出\nnode test/core/block.test.mjs failed.\n\n## 未完成或待决问题\n旧测试不在 scope 内。\n",
            ),
          );
        } else {
          workerV2Handoff = prompt;
          fs.writeFileSync(
            path.join(cwd, "test", "core", "block.test.mjs"),
            [
              `import assert from "node:assert/strict";`,
              `import { renderBlock } from "../../src/core/block.mjs";`,
              `const out = renderBlock();`,
              `assert.equal(out.glyph, "▀");`,
              `assert.equal(out.bg, null);`,
              ``,
            ].join("\n"),
            "utf8",
          );
          fs.writeFileSync(
            resolveWorkerDropboxReceiptPath(server.store, runId),
            serializeFrontmatterMarkdown(
              {
                run_id: runId,
                contract_version: card.contract_version,
                outcome: "completed",
                input_ref: "HEAD",
                output_ref: "HEAD",
                changed_paths: ["src/core/block.mjs", "test/core/block.test.mjs"],
                accept_result: "pass",
                is_bugfix: false,
                complexity_escalate: false,
              },
              "## 改动说明\n更新透明渲染实现与对应单测。\n\n## 验证命令与真实输出\nnode test/core/block.test.mjs -> exit 0\n\n## 未完成或待决问题\n无\n",
            ),
          );
        }
      } else if (role === "advisor") {
        advisorHandoff = prompt;
        fs.writeFileSync(
          rPath,
          serializeFrontmatterMarkdown(
            {
              run_id: runId,
              contract_version: card.contract_version,
              outcome: "resolved",
              chosen_approach:
                "Add legacy test/core/block.test.mjs to scope and update assertion to transparent zero-'black' rendering.",
              decision_kind: "contract_amendment",
              requires_contract_change: true,
              requires_scope_expansion: true,
              requires_human_approval: false,
              contract_amendment: {
                rationale:
                  "Verified contradiction: BRIEF demands transparent zero-'black' rendering, while out-of-scope legacy test/core/block.test.mjs asserts inverted '▄' with bg='black'.",
                add_scope_paths: ["test/core/block.test.mjs"],
                clarification_note:
                  "Update test/core/block.test.mjs to assert glyph '▀' and bg null (transparent, zero 'black') with equivalent assertion strength.",
              },
            },
            "## 技术取舍\n旧测试与新透明渲染需求直接冲突。\n\n## 授权裁决\n将 test/core/block.test.mjs 纳入范围并以等价断言替换。\n",
          ),
        );
      } else if (role === "reviewer") {
        reviewV2Handoff = prompt;
        fs.writeFileSync(
          rPath,
          serializeFrontmatterMarkdown(
            {
              run_id: runId,
              contract_version: card.contract_version,
              reviewed_ref: "HEAD",
              verdict: "pass",
              p0: 0,
              p1: 0,
              p2: 0,
            },
            "## 结论\n通过，已核验新断言强度。\n\n## 缺陷清单\n无\n\n## 测试真实性与复现核查\n真实单测已通过。\n",
          ),
        );
      }
    });

    server = new KilndServer({
      kilnHome,
      port: 0,
      enableOrchestrator: true,
      tokenSecret: "amend-e2e-secret-0123456789abcdef",
    });
    servers.push(server);
    server.backendRegistry.register(backend);
    setupSpaceAndWorkflows(server, repoPath, "cruise");
    server.store.createTask(
      createAmendmentTaskCard({
        id: "t-s2-block",
        title: "Transparent BlockRenderer",
        scope: ["src/core/block.mjs"],
      }),
      "# BRIEF\nRender transparent cells with zero 'black' background.\n",
    );

    await server.start();
    await server.orchestrator.wake();
    await waitUntil(() => server.store.getTaskIndex("t-s2-block")?.status === "done");

    const finalCard = server.store.readTaskCard("t-s2-block");
    expect(finalCard.contract_version).toBe(2);
    expect(finalCard.contract.scope).toEqual(["src/core/block.mjs", "test/core/block.test.mjs"]);

    expect(advisorHandoff).toContain("contract_amendment");
    expect(workerV2Handoff).toContain("contract_version: 2");
    expect(workerV2Handoff).toContain("test/core/block.test.mjs");
    expect(workerV2Handoff).toContain("历史裁决 (decisions)");
    expect(reviewV2Handoff).toContain("历史裁决 (decisions)");
    expect(reviewV2Handoff).toContain("尊重已生效裁决");

    const decisionsMd = fs.readFileSync(server.store.paths.decisionsMd("t-s2-block"), "utf8");
    expect(decisionsMd).toContain("decider: advisor");
    expect(decisionsMd).toContain("category: advisor_contract_amendment");
    expect(decisionsMd).toContain("contract_version: 2");
    expect(decisionsMd).toContain("test/core/block.test.mjs");
    expect(decisionsMd).toContain("等价或更强的断言");

    const boardEntries = readTaskBoardEntries(server.store.paths.taskDir("t-s2-block"));
    expect(
      boardEntries.some(
        (e) => e.kind === "advise" && e.status === "ok" && e.summary.includes("v1->v2"),
      ),
    ).toBe(true);

    const amendEvents = server.store
      .readStateEvents("t-s2-block")
      .filter((ev) => ev.type === "contract_updated" && ev.amended_by === "advisor");
    expect(amendEvents).toHaveLength(1);
    expect(amendEvents[0]).toMatchObject({
      type: "contract_updated",
      from_version: 1,
      to_version: 2,
      amended_by: "advisor",
    });

    // Delete index.sqlite and rebuild from disk -> contract_version & advisor count survive!
    await server.stop();
    servers.pop();
    fs.rmSync(server.store.paths.indexSqlite, { force: true });
    fs.rmSync(`${server.store.paths.indexSqlite}-wal`, { force: true });
    fs.rmSync(`${server.store.paths.indexSqlite}-shm`, { force: true });

    const rebuiltServer = new KilndServer({
      kilnHome,
      port: 0,
      enableOrchestrator: false,
      tokenSecret: "amend-e2e-secret-0123456789abcdef",
    });
    servers.push(rebuiltServer);
    expect(rebuiltServer.store.getTaskIndex("t-s2-block")?.contract_version).toBe(2);
    expect(rebuiltServer.store.getTaskIndex("t-s2-block")?.status).toBe("done");
    expect(
      rebuiltServer.store
        .readStateEvents("t-s2-block")
        .filter((ev) => ev.type === "contract_updated" && ev.amended_by === "advisor"),
    ).toHaveLength(1);
  });

  it("enforces every fail-closed guardrail in live orchestrator finalizeAdvisorRun (including 2nd amendment after sqlite rebuild)", async () => {
    async function runRejectedScenario(opts: {
      name: string;
      workspaceMode?: WorkspaceMode;
      autonomy?: AutonomyMode;
      requiresHumanApproval?: boolean;
      addScopePaths?: string[];
      clarificationNote?: string;
      freezeFrozenTest?: boolean;
    }): Promise<void> {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-amend-deny-"));
      roots.push(root);
      const kilnHome = path.join(root, "kiln-home");
      const repoPath = path.join(root, "repo");
      initBlockRendererRepo(repoPath);

      const wsMode = opts.workspaceMode ?? "git_worktree";
      const autonomy = opts.autonomy ?? "cruise";
      const hostTarget = path.join(root, "host-target.txt");
      fs.writeFileSync(hostTarget, "orig\n", "utf8");
      const initialScope = wsMode === "host_scoped" ? [hostTarget] : ["src/core/block.mjs"];

      let server!: KilndServer;
      const backend = makeMockAmendmentBackend(({ taskId, role, runId }) => {
        const card = server.store.readTaskCard(taskId);
        const runDir = findRunDir(server, taskId, runId);
        if (role === "worker") {
          fs.writeFileSync(
            resolveWorkerDropboxReceiptPath(server.store, runId),
            serializeFrontmatterMarkdown(
              {
                run_id: runId,
                contract_version: card.contract_version,
                outcome: "need_decision",
                category: "technical_ambiguity",
                input_ref: wsMode === "git_worktree" ? "HEAD" : wsMode,
                output_ref: wsMode === "git_worktree" ? "HEAD" : wsMode,
                changed_paths: [],
                accept_result: "fail",
                is_bugfix: false,
                complexity_escalate: false,
                question: `Trigger advisor check for ${opts.name}`,
              },
              "## 改动说明\n待定\n\n## 验证命令与真实输出\n未通过\n\n## 未完成或待决问题\n需要裁决\n",
            ),
          );
        } else if (role === "advisor") {
          fs.writeFileSync(
            server.store.paths.receiptMd(taskId, runDir),
            serializeFrontmatterMarkdown(
              {
                run_id: runId,
                contract_version: card.contract_version,
                outcome: "resolved",
                chosen_approach: `Attempt amendment (${opts.name})`,
                decision_kind: "contract_amendment",
                requires_scope_expansion: true,
                requires_human_approval: opts.requiresHumanApproval ?? false,
                contract_amendment: {
                  rationale: `Testing guardrail rejection for ${opts.name} with concrete conflict note.`,
                  add_scope_paths: opts.addScopePaths ?? ["test/core/block.test.mjs"],
                  ...(opts.clarificationNote !== undefined
                    ? { clarification_note: opts.clarificationNote }
                    : {}),
                },
              },
              "## 技术取舍\n测试护栏。\n\n## 授权裁决\n测试拒绝。\n",
            ),
          );
        }
      });

      server = new KilndServer({
        kilnHome,
        port: 0,
        enableOrchestrator: true,
        tokenSecret: "amend-deny-secret-0123456789abcdef",
      });
      servers.push(server);
      server.backendRegistry.register(backend);
      setupSpaceAndWorkflows(server, repoPath, autonomy);

      const frozenSnap = opts.freezeFrozenTest
        ? computeFrozenSnapshot(
            repoPath,
            ["test/core/frozen.test.mjs"],
            "node test/core/block.test.mjs",
          )
        : null;

      const taskId = `t-deny-${opts.name.replace(/[^a-z0-9]/gi, "-").toLowerCase()}`;
      server.store.createTask(
        createAmendmentTaskCard({
          id: taskId,
          title: `Deny ${opts.name}`,
          workspaceMode: wsMode,
          autonomy,
          scope: initialScope,
          ...(frozenSnap ? { acceptFilesHash: frozenSnap.hash } : {}),
        }),
        "# BRIEF\nGuardrail test.\n",
      );
      if (frozenSnap) {
        fs.writeFileSync(
          path.join(server.store.paths.taskDir(taskId), "frozen_baseline.json"),
          `${JSON.stringify(frozenSnap, null, 2)}\n`,
          "utf8",
        );
      }

      await server.start();
      await server.orchestrator.wake();
      await waitUntil(() => server.store.getTaskIndex(taskId)?.status === "waiting");

      expect(server.store.readTaskCard(taskId).contract_version, opts.name).toBe(1);
      expect(server.store.readTaskCard(taskId).contract.scope, opts.name).toEqual(initialScope);
      expect(server.pendingDecisions.get(taskId)?.reason, opts.name).toBe(
        "advisor_invalid_contract_amendment",
      );
      expect(server.pendingDecisions.get(taskId)?.category, opts.name).toBe(
        "advisor_guardrail_escalation",
      );

      await server.stop();
      servers.pop();
    }

    await runRejectedScenario({ name: "host_scoped", workspaceMode: "host_scoped" });
    await runRejectedScenario({ name: "copilot", autonomy: "copilot" });
    await runRejectedScenario({ name: "src-file", addScopePaths: ["src/core/other.mjs"] });
    await runRejectedScenario({ name: "glob", addScopePaths: ["test/**"] });
    await runRejectedScenario({ name: "traversal", addScopePaths: ["../outside.test.mjs"] });
    await runRejectedScenario({
      name: "high-risk-test",
      addScopePaths: ["packages/kernel/src/state/__tests__/state.test.ts"],
    });
    await runRejectedScenario({
      name: "frozen-baseline",
      addScopePaths: ["test/core/frozen.test.mjs"],
      freezeFrozenTest: true,
    });
    await runRejectedScenario({ name: "requires-human", requiresHumanApproval: true });
    await runRejectedScenario({
      name: "weaken-note",
      addScopePaths: [],
      clarificationNote: "Use test.skip to skip tests and bypass gate.",
    });

    // 10th guardrail: 2nd advisor auto-amendment attempt fails closed even after index.sqlite delete+rebuild!
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-amend-cap-"));
    roots.push(root2);
    const kilnHome2 = path.join(root2, "kiln-home");
    const repoPath2 = path.join(root2, "repo");
    initBlockRendererRepo(repoPath2);

    let srv!: KilndServer;
    let adviseCount = 0;
    const capBackend = makeMockAmendmentBackend(({ taskId, role, runId }) => {
      const card = srv.store.readTaskCard(taskId);
      const runDir = findRunDir(srv, taskId, runId);
      if (role === "worker") {
        fs.writeFileSync(
          resolveWorkerDropboxReceiptPath(srv.store, runId),
          serializeFrontmatterMarkdown(
            {
              run_id: runId,
              contract_version: card.contract_version,
              outcome: "need_decision",
              category: "technical_ambiguity",
              input_ref: "HEAD",
              output_ref: "HEAD",
              changed_paths: [],
              accept_result: "fail",
              is_bugfix: false,
              complexity_escalate: false,
              question: `Worker asks advisor on v${card.contract_version}`,
            },
            "## 改动说明\n待定\n\n## 验证命令与真实输出\n未通过\n\n## 未完成或待决问题\n需要裁决\n",
          ),
        );
      } else if (role === "advisor") {
        adviseCount += 1;
        fs.writeFileSync(
          srv.store.paths.receiptMd(taskId, runDir),
          serializeFrontmatterMarkdown(
            {
              run_id: runId,
              contract_version: card.contract_version,
              outcome: "resolved",
              chosen_approach: `Amendment attempt #${adviseCount}`,
              decision_kind: "contract_amendment",
              requires_scope_expansion: true,
              contract_amendment: {
                rationale: `Conflict #${adviseCount}: legacy test conflicts with transparent rendering requirement.`,
                add_scope_paths:
                  adviseCount === 1 ? ["test/core/block.test.mjs"] : ["test/core/extra.test.mjs"],
              },
            },
            "## 技术取舍\n修订范围。\n\n## 授权裁决\n执行修订。\n",
          ),
        );
      }
    });

    srv = new KilndServer({
      kilnHome: kilnHome2,
      port: 0,
      enableOrchestrator: true,
      tokenSecret: "amend-cap-secret-0123456789abcdef",
    });
    servers.push(srv);
    srv.backendRegistry.register(capBackend);
    setupSpaceAndWorkflows(srv, repoPath2, "overnight");
    srv.store.createTask(
      createAmendmentTaskCard({
        id: "t-cap",
        title: "Cap Test",
        autonomy: "overnight",
        scope: ["src/core/block.mjs"],
      }),
      "# BRIEF\nCap test.\n",
    );

    await srv.start();
    await srv.orchestrator.wake();
    await waitUntil(() => srv.store.readTaskCard("t-cap").contract_version === 2);
    await srv.stop();
    servers.pop();

    fs.rmSync(srv.store.paths.indexSqlite, { force: true });
    fs.rmSync(`${srv.store.paths.indexSqlite}-wal`, { force: true });
    fs.rmSync(`${srv.store.paths.indexSqlite}-shm`, { force: true });

    srv = new KilndServer({
      kilnHome: kilnHome2,
      port: 0,
      enableOrchestrator: true,
      tokenSecret: "amend-cap-secret-0123456789abcdef",
    });
    servers.push(srv);
    srv.backendRegistry.register(capBackend);
    await srv.start();
    await srv.orchestrator.wake();

    await waitUntil(() => srv.store.getTaskIndex("t-cap")?.status === "waiting");
    expect(srv.store.readTaskCard("t-cap").contract_version).toBe(2);
    expect(srv.store.readTaskCard("t-cap").contract.scope).toEqual([
      "src/core/block.mjs",
      "test/core/block.test.mjs",
    ]);
    expect(srv.pendingDecisions.get("t-cap")?.reason).toBe("advisor_invalid_contract_amendment");
  }, 30_000);
});
