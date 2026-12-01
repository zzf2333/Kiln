import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BackendRegistry, FakeBackend } from "../../backend/index.js";
import { KilndServer } from "../daemon.js";

describe("Intake BRIEF.md & draft patch resilience on MCP-enabled backends", () => {
  const tempDirs: string[] = [];
  const servers: KilndServer[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) await srv.stop();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-persists BRIEF.md when MCP-enabled PM dumps finalized BRIEF in prose, parses kiln-draft-patch regardless of mcpEnabled, and injects draft snapshot on reused turns", async () => {
    const kilnHome = makeTempDir("kiln-brief-sync-");
    const repoDir = makeTempDir("kiln-brief-repo-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });

    // codex is the first default agent and has mcpInjection: true in FakeBackend!
    const fakeBackend = new FakeBackend();
    const registry = new BackendRegistry();
    registry.register(fakeBackend);
    const server = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      backendRegistry: registry,
      enableOrchestrator: false,
      tokenSecret: "brief-sync-secret-0123456789abcdef",
    });
    servers.push(server);

    server.store.writeSpace({
      schema_version: 1,
      id: "kiln",
      name: "Kiln",
      repo_path: repoDir,
      default_branch: "main",
      default_accept_cmd: "pnpm test",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });

    const createRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-v009-bug1",
          space: "kiln",
          track: "L2",
          workspace_mode: "git_worktree",
          intake_open: true,
        }),
      }),
    );
    expect(createRes.status).toBe(201);

    const sseDraftUpdates: Array<{ draftId: string; brief_markdown?: string }> = [];
    const unsub = server.sseHub.subscribe((ev) => {
      if (ev.type === "intake.progress" && ev.kind === "draft_updated") {
        const payload = ev as unknown as { draftId: string; brief_markdown?: string };
        sseDraftUpdates.push({
          draftId: payload.draftId,
          ...(payload.brief_markdown !== undefined
            ? { brief_markdown: payload.brief_markdown }
            : {}),
        });
      }
    });

    // Exact reproduction of screenshot bug: MCP-enabled PM outputs finalized BRIEF.md in prose/fence
    // without calling wb_plan and without kiln-draft-patch, telling user to manually copy-paste!
    const dumpedBrief = [
      "## 1. 目标与用户场景",
      "在 v0.0.9 首轮质量收口中彻底修复立项定稿未写入 BRIEF.md 的问题。",
      "",
      "## 2. 已确认规则与关键流程 / 边界",
      "1. 精简 wb_plan MCP Schema 顶层结构。",
      "2. chat.ts 全模式支持补丁解析与定稿兜底同步。",
      "",
      "## 3. 选定落地方案与关键取舍",
      "收敛单一草稿合并函数，消除 MCP/非 MCP 双轨漂移。",
      "",
      "## 4. 范围边界（做什么 / 明确不做什么）",
      "- 做什么：packages/mcp、packages/kernel、apps/web。",
      "- 明确不做什么：不引入新第三方依赖。",
      "",
      "## 5. 可观察验收场景",
      "- PM 输出定稿后右侧《产品方案》自动填充就绪，无需手工复制。",
    ].join("\n");

    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          delta: false,
          text: [
            "一、立项契约建议已确认。",
            "",
            "二、定稿《产品方案 (BRIEF.md)》（复制填入「产品方案 → 编辑原文」）",
            "```markdown",
            dumpedBrief,
            "```",
          ].join("\n"),
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );

    const turn1Res = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-v009-bug1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "出定稿方案让我确认" }),
      }),
    );
    expect(turn1Res.status).toBe(200);
    const turn1Json = (await turn1Res.json()) as {
      brief_markdown?: string;
      reply: { text: string };
    };
    expect(turn1Json.brief_markdown).toContain("## 1. 目标与用户场景");
    expect(turn1Json.brief_markdown).toContain("## 5. 可观察验收场景");
    expect(server.store.readDraftBrief("d-v009-bug1")).toContain("## 3. 选定落地方案与关键取舍");
    expect(turn1Json.reply.text).not.toContain("复制填入「产品方案 → 编辑原文」");
    expect(sseDraftUpdates.some((u) => u.brief_markdown?.includes("## 1. 目标与用户场景"))).toBe(
      true,
    );

    // Turn 2 on reused MCP session: verifies snapshot injection + kiln-draft-patch parsing on MCP backend
    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          delta: false,
          text: [
            "已同步更新立项契约与完整交付蓝图。",
            "```kiln-draft-patch",
            JSON.stringify({
              title: "v0.0.9 修复立项定稿自动落盘 BRIEF.md",
              priority: "P1",
              workflow_preset: "full_delivery",
              pm_rationale: "跨四包修复启用完整交付",
              open_questions: [],
              contract: {
                goal: "确保 PM 定稿 100% 自动同步 BRIEF.md",
                end: "右侧产品方案实时就绪且全仓测试通过",
                accept_cmd: "pnpm check && pnpm typecheck && pnpm test",
                scope: ["packages/mcp/src/**", "packages/kernel/src/**", "apps/web/src/**"],
                non_goals: ["不新增第三方依赖"],
              },
            }),
            "```",
          ].join("\n"),
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );

    const turn2Res = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-v009-bug1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "把契约字段也同步填上" }),
      }),
    );
    unsub();
    expect(turn2Res.status).toBe(200);
    const turn2Json = (await turn2Res.json()) as {
      draft: {
        title: string;
        priority: string;
        workflow?: { preset: string; pm_rationale?: string };
        contract: { goal?: string; end?: string; scope?: string[] };
      };
      reply: { text: string };
    };
    expect(turn2Json.draft.title).toBe("v0.0.9 修复立项定稿自动落盘 BRIEF.md");
    expect(turn2Json.draft.priority).toBe("P1");
    expect(turn2Json.draft.workflow?.preset).toBe("full_delivery");
    expect(turn2Json.draft.workflow?.pm_rationale).toBe("跨四包修复启用完整交付");
    expect(turn2Json.draft.contract.scope).toEqual([
      "packages/mcp/src/**",
      "packages/kernel/src/**",
      "apps/web/src/**",
    ]);
    expect(turn2Json.reply.text).not.toContain("kiln-draft-patch");

    const sent = fakeBackend.getRecordedSends();
    expect(sent.some((m) => m.message.includes("brief=已生成"))).toBe(true);

    // Also verify wb_plan(upsert_draft) via MCP RPC supports workflow_preset + pm_rationale identically
    const intakeToken = server.issueRunToken({
      taskId: "d-v009-bug1",
      runId: "chat-intake-rpc",
      role: "intake",
      contractVersion: 1,
    });
    const rpcRes = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_plan",
      headers: {
        Authorization: `Bearer ${intakeToken}`,
        "Content-Type": "application/json",
      },
      rawBody: JSON.stringify({
        mode: "upsert_draft",
        draft_id: "d-v009-bug1",
        workflow_preset: "standard_dev",
        pm_rationale: "收敛为标准开发",
      }),
    });
    expect(rpcRes.status).toBe(200);
    const afterRpc = server.store.readDraft("d-v009-bug1")!;
    expect(afterRpc.workflow?.preset).toBe("standard_dev");
    expect(afterRpc.workflow?.pm_rationale).toBe("收敛为标准开发");
  });

  it("strips standalone copy-paste prompts in fenced & unfenced replies, preserves H1 title, and extracts explicit prose contract fields", async () => {
    const kilnHome = makeTempDir("kiln-brief-prose-");
    const repoDir = makeTempDir("kiln-brief-prose-repo-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });

    const fakeBackend = new FakeBackend();
    const registry = new BackendRegistry();
    registry.register(fakeBackend);
    const server = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      backendRegistry: registry,
      enableOrchestrator: false,
      tokenSecret: "brief-prose-secret-0123456789abcdef",
    });
    servers.push(server);

    server.store.writeSpace({
      schema_version: 1,
      id: "kiln",
      name: "Kiln",
      repo_path: repoDir,
      default_branch: "main",
      default_accept_cmd: "pnpm test",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });

    // Scenario 1A: Fenced BRIEF.md + labeled prose contract + trailing standalone hand-fill sentence
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-prose-fenced",
          space: "kiln",
          track: "L2",
          workspace_mode: "git_worktree",
          intake_open: true,
        }),
      }),
    );

    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          delta: false,
          text: [
            "需求边界已经全部对齐！立项契约建议如下：",
            "交付终点 (end):",
            "右侧产品方案自动就绪且全仓检查与测试全部通过",
            "验收命令 (accept_cmd):",
            "`pnpm check && pnpm typecheck && pnpm test`",
            "可改范围 (scope):",
            "`packages/kernel/src/server/**, apps/web/src/**`",
            "明确不做 (non_goals):",
            "- 不引入新第三方依赖",
            "- 不修改 REVIEW.md §2/§3 放行规则",
            "",
            "二、定稿《产品方案 (BRIEF.md)》如下：",
            "",
            "```markdown",
            "# 产品方案：定稿围栏直出自动落盘验证（场景一A）",
            "## 1. 目标与用户场景",
            "确保只读立项会话输出定稿方案时自动写入 BRIEF.md 并更新右侧面板。",
            "## 2. 已确认规则与关键流程 / 边界",
            "- 彻底修复定稿提示复制填入「编辑原文」的问题；",
            "- 严格保持只读会话安全护栏。",
            "## 3. 选定落地方案与关键取舍",
            "统一走 upsertDraftFromAgentPatch 单源写入并实时推送 SSE。",
            "## 4. 范围边界（做什么 / 明确不做什么）",
            "- 做什么：修改 `packages/kernel/src/server/**` 与 `apps/web/src/**`。",
            "- 明确不做什么：不新增第三方依赖。",
            "## 5. 可观察验收场景",
            "- 执行 `pnpm test` 通过；",
            "- Web 右侧直接渲染产品方案预览。",
            "```",
            "",
            "由于当前会话处于只读模式无法直接写文件，请复制上方代码块内容粘贴填入右侧「编辑原文」面板（BRIEF.md），填写完成后即可点击确认立项！",
          ].join("\n"),
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );

    const resA = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-prose-fenced/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "请给出定稿" }),
      }),
    );
    expect(resA.status).toBe(200);
    const jsonA = (await resA.json()) as {
      brief_markdown?: string;
      draft: {
        title: string;
        contract: {
          goal?: string;
          end?: string;
          accept_cmd?: string;
          scope?: string[];
          non_goals?: string[];
        };
      };
      reply: { text: string };
    };
    expect(jsonA.reply.text).not.toContain("复制上方代码块");
    expect(jsonA.reply.text).not.toContain("粘贴填入右侧");
    expect(
      jsonA.brief_markdown?.startsWith("# 产品方案：定稿围栏直出自动落盘验证（场景一A）"),
    ).toBe(true);
    expect(jsonA.brief_markdown).toContain("彻底修复定稿提示复制填入「编辑原文」的问题");
    expect(jsonA.brief_markdown).not.toContain("由于当前会话处于只读模式");
    expect(jsonA.draft.contract.end).toBe("右侧产品方案自动就绪且全仓检查与测试全部通过");
    expect(jsonA.draft.contract.accept_cmd).toBe("pnpm check && pnpm typecheck && pnpm test");
    expect(jsonA.draft.contract.scope).toEqual([
      "packages/kernel/src/server/**",
      "apps/web/src/**",
    ]);
    expect(jsonA.draft.contract.non_goals).toEqual([
      "不引入新第三方依赖",
      "不修改 REVIEW.md §2/§3 放行规则",
    ]);

    // Scenario 1B: Unfenced BRIEF.md with top-level `# 产品方案：...` + trailing standalone hand-fill sentence
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-prose-unfenced",
          space: "kiln",
          track: "L2",
          workspace_mode: "git_worktree",
          intake_open: true,
        }),
      }),
    );

    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          delta: false,
          text: [
            "好的，根据我们的讨论，以下是最终定稿《产品方案 (BRIEF.md)》：",
            "",
            "# 产品方案：定稿正文直出自动落盘验证（场景一B）",
            "",
            "## 1. 目标与用户场景",
            "在 PM 未调用工具而直接输出无围栏多章节方案时，自动提取完整 BRIEF.md 并剥离手填诱导。",
            "",
            "## 2. 已确认规则与关键流程 / 边界",
            "- 首行一级标题必须完整保留；",
            "- 末尾引导手动复制话术不得混入 BRIEF.md。",
            "",
            "## 3. 选定落地方案与关键取舍",
            "在服务端收敛定稿提取边界。",
            "",
            "## 4. 范围边界（做什么 / 明确不做什么）",
            "- 做什么：更新 `packages/kernel/src/server/brief-fallback.ts` 与对应单测；",
            "- 明确不做什么：不触碰无关模块。",
            "",
            "## 5. 可观察验收场景",
            "- 执行 `pnpm test` 通过；",
            "- Web 工作台右侧产品方案直接展示预览。",
            "",
            "请把上面的《产品方案》手动复制填入右侧「编辑原文」框里保存，然后确认立项。",
          ].join("\n"),
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );

    const resB = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-prose-unfenced/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "直接输出无围栏定稿" }),
      }),
    );
    expect(resB.status).toBe(200);
    const jsonB = (await resB.json()) as {
      brief_markdown?: string;
      draft: {
        contract: {
          goal?: string;
          end?: string;
          accept_cmd?: string;
          scope?: string[];
        };
      };
      reply: { text: string };
    };
    expect(jsonB.reply.text).not.toContain("手动复制填入右侧");
    const diskBriefB = server.store.readDraftBrief("d-prose-unfenced") ?? "";
    expect(diskBriefB.startsWith("# 产品方案：定稿正文直出自动落盘验证（场景一B）")).toBe(true);
    expect(diskBriefB).not.toContain("手动复制填入右侧");
    expect(diskBriefB).not.toContain("编辑原文");
    expect(jsonB.draft.contract.goal).toContain("直接输出无围栏多章节方案");
    expect(jsonB.draft.contract.end).toContain("Web 工作台右侧产品方案直接展示预览");
    expect(jsonB.draft.contract.accept_cmd).toBe("pnpm test");
    expect(jsonB.draft.contract.scope).toEqual(["packages/kernel/src/server/brief-fallback.ts"]);

    // Scenario 1C: Unfenced BRIEF.md + trailing kiln-options / kiln-split-cards must not pollute BRIEF.md
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-opt", space: "kiln", track: "L2", intake_open: true }),
      }),
    );
    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          delta: false,
          text: [
            "以下是最终定稿《产品方案 (BRIEF.md)》：",
            "# 产品方案：控制围栏隔离",
            "## 1. 目标与用户场景",
            "验证无围栏定稿末尾附带 kiln-options 或 kiln-split-cards 时不污染 BRIEF.md 文件正文。",
            "## 2. 已确认规则与关键流程 / 边界",
            "- 控制围栏只用于前端交互，不进入方案正文。",
            "## 3. 选定落地方案与关键取舍",
            "先剥离控制围栏再提取无围栏方案。",
            "## 4. 范围边界（做什么 / 明确不做什么）",
            "- 做什么：`packages/kernel/src/server/**`。",
            "## 5. 可观察验收场景",
            "- 执行 `pnpm test` 通过。",
            "```kiln-options",
            '{"questions":[{"number":"1","title":"是否按此方案立项？","options":[{"key":"A","label":"确认","detail":"建卡","recommended":true},{"key":"B","label":"微调","detail":"补充"}]}]}',
            "```",
            "```kiln-split-cards",
            '{"cards":[]}',
            "```",
          ].join("\n"),
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );
    const resC = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-opt/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "带选项定稿" }),
      }),
    );
    const jsonC = (await resC.json()) as { reply: { questions?: Array<{ number: string }> } };
    const diskBriefC = server.store.readDraftBrief("d-opt") ?? "";
    expect(diskBriefC).toContain("# 产品方案：控制围栏隔离");
    expect(diskBriefC).not.toContain("```kiln-options");
    expect(diskBriefC).not.toContain("```kiln-split-cards");
    expect(diskBriefC).not.toContain("是否按此方案立项");
    expect(diskBriefC).not.toContain('"cards"');
    expect(jsonC.reply.questions?.[0]?.number).toBe("1");
  });
});
