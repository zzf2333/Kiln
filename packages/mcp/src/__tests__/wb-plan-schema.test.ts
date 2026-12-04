import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createKilnMcpServer } from "../index.js";
import { KilnSocketRpcClient, type KilnRpcTransport } from "../client.js";

describe("wb_plan host-compatible flat schema & ergonomic upsert_draft", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function createPair(onRpc: (req: Parameters<KilnRpcTransport>[0]) => Promise<unknown>) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const rpcClient = new KilnSocketRpcClient({
      token: "tok-v009-schema",
      socketPath: "/tmp/kiln-wbplan-schema.sock",
      transport: async (req) => ({
        status: 200,
        body: await onRpc(req),
      }),
    });
    const mcpServer = createKilnMcpServer({ client: rpcClient });
    const mcpClient = new Client({ name: "v009-test-client", version: "0.0.9" });
    await mcpServer.connect(serverTransport);
    await mcpClient.connect(clientTransport);
    cleanups.push(async () => {
      await mcpClient.close();
      await mcpServer.close();
    });
    return { mcpClient, rpcClient };
  }

  it("exposes a compact (< 6KB), $ref-free, top-level anyOf-free wb_plan schema for Codex/Gemini/Claude", async () => {
    const { mcpClient } = await createPair(async () => ({ ok: true }));
    const listed = await mcpClient.listTools();
    const wbPlan = listed.tools.find((t) => t.name === "wb_plan");
    expect(wbPlan).toBeDefined();

    const schema = wbPlan!.inputSchema;
    expect(schema.type).toBe("object");
    expect(schema.required).toEqual(["mode"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema).not.toHaveProperty("anyOf");
    expect(schema).not.toHaveProperty("oneOf");
    expect(schema).not.toHaveProperty("allOf");

    const serialized = JSON.stringify(schema);
    expect(serialized).not.toContain('"$ref"');
    expect(serialized.length).toBeLessThan(6_000);

    const props = schema.properties as Record<string, unknown>;
    for (const expectedKey of [
      "mode",
      "draft_id",
      "task_id",
      "title",
      "space",
      "priority",
      "track",
      "workspace_mode",
      "workflow_preset",
      "pm_rationale",
      "workflow",
      "depends_on",
      "open_questions",
      "contract",
      "brief_markdown",
      "affected_stages",
      "rationale",
      "question",
      "options",
    ]) {
      expect(props).toHaveProperty(expectedKey);
    }
    expect(props).not.toHaveProperty("cards");
    expect(props).not.toHaveProperty("auto_resume");
  });

  it("normalizes workflow_preset, pm_rationale, and string/multiline contract lists in wb_plan(upsert_draft)", async () => {
    const capturedBodies: unknown[] = [];
    const { mcpClient } = await createPair(async (req) => {
      capturedBodies.push(JSON.parse(req.rawBody) as unknown);
      return { ok: true, mode: "upsert_draft" };
    });

    const result = await mcpClient.callTool({
      name: "wb_plan",
      arguments: {
        mode: "upsert_draft",
        draft_id: "d-v009-1",
        title: "修复 PM 未自动写入 BRIEF.md",
        workflow_preset: "full_delivery",
        pm_rationale: "跨四包修复，启用顾问+独立验收完整交付",
        open_questions: [],
        contract: {
          goal: "确保 PM 定稿 100% 写入 BRIEF.md",
          end: "右侧产品方案实时就绪，零手动复制",
          accept_cmd: "pnpm check && pnpm typecheck && pnpm test",
          scope: "packages/mcp/src/**\npackages/kernel/src/**",
          non_goals: "- 不引入新第三方依赖\n- 不修改 REVIEW.md §2/§3",
        },
        brief_markdown: "## 1. 目标与用户场景\n修复 PM 未写入 BRIEF.md 的重大缺陷。",
      },
    });

    expect(result.isError).toBeFalsy();
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]).toMatchObject({
      mode: "upsert_draft",
      draft_id: "d-v009-1",
      workflow_preset: "full_delivery",
      pm_rationale: "跨四包修复，启用顾问+独立验收完整交付",
      contract: {
        scope: ["packages/mcp/src/**", "packages/kernel/src/**"],
        non_goals: ["不引入新第三方依赖", "不修改 REVIEW.md §2/§3"],
      },
      brief_markdown: "## 1. 目标与用户场景\n修复 PM 未写入 BRIEF.md 的重大缺陷。",
    });
  });
});
