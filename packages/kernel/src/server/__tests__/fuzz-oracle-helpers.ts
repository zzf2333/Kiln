import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  RosterConfigSchema,
  SpaceConfigSchema,
  buildCustomWorkflow,
  serializeFrontmatterMarkdown,
  type RoleId,
  type TaskCard,
} from "@kiln/protocol";
import { FakeBackend, type FakeTurnScript } from "../../backend/index.js";
import { deriveTaskStatus } from "../../store/index.js";
import { KilndServer } from "../daemon.js";

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function initFuzzGitRepo(root: string): { repoPath: string; baseCommit: string } {
  const repoPath = path.join(root, "repo");
  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "fuzz@kiln.local"], {
    cwd: repoPath,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Kiln Fuzz"], { cwd: repoPath, stdio: "ignore" });
  fs.writeFileSync(path.join(repoPath, "src", "app.ts"), "export const v = 0;\n");
  execFileSync("git", ["add", "src/app.ts"], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoPath, stdio: "ignore" });
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoPath,
    encoding: "utf8",
  }).trim();
  return { repoPath, baseCommit };
}

export function makeFuzzRoster() {
  return RosterConfigSchema.parse({
    schema_version: 2,
    heterogeneous_review: false,
    roster: {
      main_dev: {
        group: "core",
        enabled: true,
        name: "Worker",
        stage: "implement",
        perm: "workspace_write",
        traits: "impl",
        mode: "agent",
        primary: { backend_id: "fake", provider: "codex", model: "gpt-5.4" },
      },
      tester: {
        group: "kernel",
        enabled: true,
        name: "Tester",
        stage: "verify",
        perm: "kernel_gate",
        traits: "verify",
        mode: "kernel",
      },
      code_reviewer: {
        group: "core",
        enabled: true,
        name: "Reviewer",
        stage: "review",
        perm: "read_only",
        traits: "review",
        mode: "agent",
        primary: { backend_id: "fake", provider: "codex", model: "gpt-5.4" },
      },
      deliverer: {
        group: "kernel",
        enabled: true,
        name: "Deliver",
        stage: "deliver",
        perm: "kernel_gate",
        traits: "deliver",
        mode: "kernel",
      },
    },
  });
}

export function makeFuzzCard(id: string, acceptHash: string, seed: number): TaskCard {
  const now = new Date().toISOString();
  const useWorktree = seed % 3 === 0;
  const includeReview = seed % 2 === 1;
  return {
    schema_version: 1,
    id,
    title: `Fuzz ${id}`,
    space: "demo",
    priority: "P1",
    track: "L1",
    workspace_mode: useWorktree ? "git_worktree" : "scratch_dir",
    autonomy: "cruise",
    parent: null,
    depends_on: [],
    contract_version: 1,
    workflow: buildCustomWorkflow({
      includePlan: false,
      includeReview,
      includeAccept: false,
      hasDeliverCmd: false,
      hostTwoPhase: false,
      deliverApproval: false,
    }),
    contract: {
      goal: `Fuzz goal ${id}`,
      end: "Done",
      accept_cmd: 'node -e "process.exit(0)"',
      accept_files_hash: acceptHash,
      scope: useWorktree ? ["src/**"] : ["."],
      deliver: { mode: "manual", cmd: null },
      human_accept: false,
      external_actions: "ask",
    },
    limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 1_000_000 },
    created_at: now,
    updated_at: now,
  };
}

export function checkLeaseInvariant(srv: KilndServer, taskId: string, contextLabel: string): void {
  const card = srv.store.readTaskCard(taskId);
  const derived = deriveTaskStatus(card, srv.store.readStateEvents(taskId));
  const lease = srv.store.getStageLease(taskId);
  if (
    derived.status === "paused" ||
    derived.status === "waiting" ||
    derived.status === "done" ||
    derived.status === "cancelled" ||
    derived.status === "external"
  ) {
    if (lease?.state === "active") {
      throw new Error(
        `${contextLabel}: active lease leaked in status=${derived.status} (runId=${lease.run_id})`,
      );
    }
  }
  if (lease?.state === "active") {
    if (
      derived.status !== "running" ||
      lease.run_id !== derived.activeRunId ||
      lease.contract_version !== card.contract_version
    ) {
      throw new Error(
        `${contextLabel}: active lease (${lease.run_id}/v${lease.contract_version}) mismatches derived (${derived.status}/${derived.activeRunId}/v${card.contract_version})`,
      );
    }
  }
}

export async function waitUntil(
  pred: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

export interface FuzzHarness {
  srv: KilndServer;
  fake: FakeBackend;
  activeRngByTask: Map<string, () => number>;
  activeTraceByTask: Map<string, string[]>;
  turnCounterByTask: Map<string, number>;
  sessionMeta: Map<string, { taskId: string; role: RoleId }>;
  sseStatusByTask: Map<string, string[]>;
  dispose: () => Promise<void>;
}

export async function createFuzzShardHarness(
  root: string,
  shard: number,
  repoPath: string,
  baseCommit: string,
): Promise<FuzzHarness> {
  const fake = new FakeBackend({
    backendId: "fake",
    interruptTurnBehavior: "reusable",
    agents: [
      {
        id: "codex",
        label: "Codex",
        capabilities: {
          interactiveChat: true,
          readOnlySandbox: true,
          approvals: true,
          mcpInjection: true,
          usageCacheBreakdown: true,
          interrupt: true,
          warmSessionReuse: true,
          contextWindowTelemetry: true,
        },
        modes: [{ id: "auto", label: "Auto" }],
        defaultModeId: "auto",
      },
    ],
    models: { codex: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: ["medium"] }] },
  });

  const activeRngByTask = new Map<string, () => number>();
  const activeTraceByTask = new Map<string, string[]>();
  const turnCounterByTask = new Map<string, number>();
  const sessionMeta = new Map<string, { taskId: string; role: RoleId }>();
  let seqCounter = 0;

  const delayFor = async (taskId: string, label: string, maxMs = 4) => {
    const rng = activeRngByTask.get(taskId);
    const ms = rng ? Math.floor(rng() * (maxMs + 1)) : 0;
    activeTraceByTask.get(taskId)?.push(`${label}(${ms}ms)`);
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  };

  const buildTurnScript = (taskId: string, role: RoleId, isNudge: boolean): FakeTurnScript => {
    const count = (turnCounterByTask.get(taskId) ?? 0) + 1;
    turnCounterByTask.set(taskId, count);
    if (role === "reviewer") {
      return [
        { kind: "approval", action: "submit_review_receipt", detail: `rev-${count}` },
        { kind: "exit", reason: "completed" },
      ];
    }
    const rng = activeRngByTask.get(taskId);
    const roll = isNudge || count >= 3 ? 0.1 : (rng?.() ?? 0.1);
    if (roll < 0.45) {
      return [
        { kind: "thinking", delayMs: 6 },
        { kind: "approval", action: "submit_worker_receipt", detail: `work-A-${count}` },
        { kind: "exit", reason: "completed" },
      ];
    }
    if (roll < 0.78) {
      return [
        { kind: "approval", action: "submit_worker_receipt", detail: `work-B-${count}` },
        { kind: "thinking", delayMs: 7 },
        { kind: "exit", reason: "completed" },
      ];
    }
    return [{ kind: "thinking" }, { kind: "exit", reason: "completed" }];
  };

  const origStart = fake.start.bind(fake);
  const origSend = fake.send.bind(fake);
  const origInterrupt = fake.interruptTurn.bind(fake);
  const origProbe = fake.probe.bind(fake);

  (fake as unknown as { start: typeof fake.start }).start = async (spec) => {
    fake.enqueueScript(buildTurnScript(spec.taskId, spec.role, false), {
      taskId: spec.taskId,
      role: spec.role,
    });
    await delayFor(spec.taskId, `start:${spec.role}`);
    const ref = await origStart(spec);
    sessionMeta.set(ref.sessionId, { taskId: spec.taskId, role: spec.role });
    return ref;
  };
  (fake as unknown as { send: typeof fake.send }).send = async (ref, message) => {
    const meta = sessionMeta.get(ref.sessionId);
    if (meta) {
      const isNudge = message.includes("尚未收到可结案的回执");
      fake.enqueueScript(buildTurnScript(meta.taskId, meta.role, isNudge), {
        taskId: meta.taskId,
        role: meta.role,
      });
      await delayFor(meta.taskId, isNudge ? "nudge-send" : "steer-send");
    }
    return await origSend(ref, message);
  };
  (fake as unknown as { interruptTurn: typeof fake.interruptTurn }).interruptTurn = async (
    ref,
    opts,
  ) => {
    const meta = sessionMeta.get(ref.sessionId);
    if (meta) await delayFor(meta.taskId, "interruptTurn", 5);
    const res = await origInterrupt(ref, opts);
    const rng = meta ? activeRngByTask.get(meta.taskId) : undefined;
    if (rng && res.interrupted && rng() < 0.15) {
      activeTraceByTask.get(meta!.taskId)?.push("interrupt-nonreusable");
      return { interrupted: true, sessionReusable: false };
    }
    return res;
  };
  (fake as unknown as { probe: typeof fake.probe }).probe = async (ref) => {
    const meta = sessionMeta.get(ref.sessionId);
    if (meta) await delayFor(meta.taskId, "probe", 3);
    const p = await origProbe(ref);
    const rng = meta ? activeRngByTask.get(meta.taskId) : undefined;
    if (rng && p.alive && rng() < 0.08) {
      activeTraceByTask.get(meta!.taskId)?.push("probe-busy");
      return { ...p, status: "running", activeTurnId: "busy-turn" };
    }
    return p;
  };

  const srv = new KilndServer({
    kilnHome: path.join(root, "kh"),
    port: 0,
    publicDir: null,
    enableOrchestrator: true,
    tokenSecret: `v011-fuzz-${shard}-secret-0123456789abcdef`,
    deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
    approvalHandler: async (req, ctx) => {
      seqCounter += 1;
      const card = srv.store.readTaskCard(ctx.taskId);
      const wsDir =
        card.workspace_mode === "git_worktree"
          ? path.join(srv.store.paths.workspaceDir(ctx.taskId), "worktree")
          : srv.store.paths.workspaceDir(ctx.taskId);
      fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(wsDir, "src", "app.ts"), `export const v = ${seqCounter};\n`);
      const spec = fake
        .getRecordedSpecs()
        .filter((s) => s.taskId === ctx.taskId && s.runId === ctx.runId)
        .at(-1);
      const token = spec?.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "";
      if (req.action === "submit_worker_receipt") {
        await srv.invokeMcpRpc({
          method: "POST",
          url: "/rpc/mcp/wb_submit_receipt",
          headers: { Authorization: `Bearer ${token}` },
          rawBody: JSON.stringify({
            markdown: serializeFrontmatterMarkdown(
              {
                run_id: ctx.runId,
                contract_version: 1,
                outcome: "completed",
                input_ref: baseCommit,
                output_ref: "HEAD",
                changed_paths: ["src/app.ts"],
                accept_result: "pass",
                is_bugfix: false,
                complexity_escalate: false,
              },
              "## 改动说明\nfuzz\n\n## 验证命令与真实输出\n0\n\n## 未完成或待决问题\n无",
            ),
          }),
        });
      } else if (req.action === "submit_review_receipt") {
        await srv.invokeMcpRpc({
          method: "POST",
          url: "/rpc/mcp/wb_submit_receipt",
          headers: { Authorization: `Bearer ${token}` },
          rawBody: JSON.stringify({
            markdown: serializeFrontmatterMarkdown(
              {
                run_id: ctx.runId,
                contract_version: 1,
                reviewed_ref: "HEAD",
                verdict: "pass",
                p0: 0,
                p1: 0,
                p2: 0,
              },
              "## 结论\npass\n\n## 缺陷清单\n无\n\n## 测试真实性与复现核查\nok",
            ),
          }),
        });
      }
      await ctx.backend.answer(req.id, true);
    },
  });
  srv.backendRegistry.register(fake);
  srv.store.writeConfig("roster", makeFuzzRoster());
  srv.store.writeSpace(
    SpaceConfigSchema.parse({
      schema_version: 1,
      id: "demo",
      name: "Demo",
      repo_path: repoPath,
      default_branch: "main",
    }),
  );

  const sseStatusByTask = new Map<string, string[]>();
  const unsub = srv.sseHub.subscribe((ev) => {
    if (ev.type === "task.updated" && ev.patch.status) {
      const arr = sseStatusByTask.get(ev.taskId) ?? [];
      arr.push(ev.patch.status);
      sseStatusByTask.set(ev.taskId, arr);
    }
  });

  await srv.start();
  return {
    srv,
    fake,
    activeRngByTask,
    activeTraceByTask,
    turnCounterByTask,
    sessionMeta,
    sseStatusByTask,
    dispose: async () => {
      unsub();
      await srv.stop().catch(() => {});
    },
  };
}
