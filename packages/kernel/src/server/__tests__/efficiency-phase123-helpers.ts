import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  LimitsConfigSchema,
  RosterConfigSchema,
  TaskCardSchema,
  createDefaultBuiltinRosterMetadata,
  serializeFrontmatterMarkdown,
  type BackendCapabilities,
  type RunEvent,
  type SessionRef,
  type TaskCard,
} from "@kiln/protocol";
import { FakeBackend, type BackendRunSpec, type ExecutionBackend } from "../../backend/index.js";
import { writeFileAtomic } from "../../store/index.js";
import type { KilndServer } from "../index.js";
import { resolveWorkerDropboxReceiptPath } from "../receipt-dropbox.js";

export const NOOP_DELIVER_STEP = {
  kind: "command" as const,
  stage: "deliver" as const,
  apply_staged: false,
  run_deliver_cmd: false,
  verify_sha256: false,
  final_accept_gate: false,
};

export function initGitRepo(root: string): { repoPath: string; baseCommit: string } {
  const repoPath = path.join(root, "repo");
  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoPath, "src", "app.ts"), "export const v = 0;\n");
  fs.writeFileSync(path.join(repoPath, "src", "a.ts"), "export const a = 0;\n");
  fs.writeFileSync(path.join(repoPath, "src", "b.ts"), "export const b = 0;\n");
  execFileSync("git", ["init", "-b", "main", repoPath], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Kiln Test"], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@kiln.local"], {
    stdio: "pipe",
  });
  execFileSync("git", ["-C", repoPath, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"], { stdio: "pipe" });
  const baseCommit = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  return { repoPath, baseCommit };
}

export async function waitUntil(
  pred: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 20_000,
): Promise<void> {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil timed out: ${label}`);
}

export function makeLimits(overrides?: Partial<ReturnType<typeof LimitsConfigSchema.parse>>) {
  return LimitsConfigSchema.parse({
    schema_version: 1,
    max_concurrent_slots: 4,
    max_waiting_wip: 6,
    p0_extra_slot: true,
    retries_per_stage: 4,
    review_rounds: 4,
    advisor_calls: 2,
    max_tokens_per_card: 5_000_000,
    warm_cache_ttl_sec: 300,
    ...overrides,
  });
}

export function makeRoster(backendId = "fake") {
  const seed = createDefaultBuiltinRosterMetadata();
  return RosterConfigSchema.parse({
    schema_version: 2,
    heterogeneous_review: true,
    roster: {
      ...seed,
      architect: {
        ...seed.architect,
        enabled: true,
        primary: { provider: "codex", model: "gpt-5.4", backend_id: backendId },
      },
      main_dev: {
        ...seed.main_dev,
        enabled: true,
        primary: { provider: "codex", model: "gpt-5.4", backend_id: backendId },
      },
      fast_fix: {
        ...seed.fast_fix,
        enabled: true,
        primary: { provider: "pi", model: "fast-exec", backend_id: backendId },
        escalation_target: "main_dev",
      },
      verifier: {
        ...seed.verifier,
        enabled: true,
        primary: { provider: "codex", model: "gpt-5.4", backend_id: backendId },
        verifier_capabilities: ["cli"],
      },
      reviewer: {
        ...seed.reviewer,
        enabled: true,
        primary: { provider: "claude", model: "claude-sonnet", backend_id: backendId },
      },
      advisor: {
        ...seed.advisor,
        enabled: true,
        primary: { provider: "claude", model: "claude-sonnet", backend_id: backendId },
      },
      deliverer: { ...seed.deliverer, enabled: true, mode: "kernel" },
    },
  });
}

export function makeWarmMultiBackend(mcpInjection = false): FakeBackend {
  const caps: BackendCapabilities = {
    interactiveChat: true,
    approvals: true,
    mcpInjection,
    usageCacheBreakdown: true,
    interrupt: true,
    readOnlySandbox: true,
    warmSessionReuse: true,
  };
  return new FakeBackend({
    backendId: "fake",
    agents: [
      { id: "codex", label: "Codex", capabilities: caps, modes: [], defaultModeId: null },
      { id: "claude", label: "Claude", capabilities: caps, modes: [], defaultModeId: null },
      { id: "pi", label: "Pi", capabilities: caps, modes: [], defaultModeId: null },
    ],
    models: {
      codex: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] }],
      claude: [{ id: "claude-sonnet", label: "Sonnet", thinkingOptions: [] }],
      pi: [{ id: "fast-exec", label: "Fast", thinkingOptions: [] }],
    },
    defaultTurnScript: [],
  });
}

export function workerReceipt(runId: string, baseRef: string, paths: string[]): string {
  return serializeFrontmatterMarkdown(
    {
      run_id: runId,
      contract_version: 1,
      outcome: "completed",
      input_ref: baseRef,
      output_ref: "HEAD",
      changed_paths: paths,
      accept_result: "pass",
      is_bugfix: false,
      complexity_escalate: false,
    },
    "## 改动说明\nupdated\n\n## 验证命令与真实输出\npass\n\n## 未完成或待决问题\n无\n",
  );
}

export function verifierReceipt(
  runId: string,
  verdict: "pass" | "fail",
  opts?: { probeFiles?: string[]; note?: string },
): string {
  return serializeFrontmatterMarkdown(
    {
      run_id: runId,
      contract_version: 1,
      verified_ref: "HEAD",
      verdict,
      entry_mode: "cli",
      passed_scenarios: verdict === "pass" ? 1 : 0,
      failed_scenarios: verdict === "pass" ? 0 : 1,
      console_errors_count: 0,
      evidence_files: [],
      ...(opts?.probeFiles ? { probe_files: opts.probeFiles } : {}),
      scenarios: [
        {
          name: "e2e-check",
          status: verdict,
          ...(opts?.note ? { note: opts.note } : {}),
          evidence_files: [],
        },
      ],
    },
    `## 验收场景明细\n- e2e-check: ${verdict}\n`,
  );
}

export function findRunDir(server: KilndServer, taskId: string, runId: string): string {
  const dirs = fs.readdirSync(server.store.paths.runsDir(taskId));
  for (const d of dirs) {
    const p = server.store.paths.runYaml(taskId, d);
    if (fs.existsSync(p) && fs.readFileSync(p, "utf8").includes(runId)) return d;
  }
  throw new Error(`RUN.yaml not found for ${taskId}/${runId}`);
}

export function mkCard(input: {
  id: string;
  title?: string;
  track?: "L1" | "L2";
  workflow: TaskCard["workflow"];
  goal: string;
  end: string;
  acceptCmd: string;
  acceptFilesHash?: string;
  scope: string[];
  requireReview?: boolean;
  now?: string;
}): TaskCard {
  const now = input.now ?? new Date().toISOString();
  return TaskCardSchema.parse({
    schema_version: 1,
    id: input.id,
    title: input.title ?? `Task ${input.id}`,
    space: "kiln",
    priority: "P1",
    track: input.track ?? "L2",
    workspace_mode: "git_worktree",
    parent: null,
    depends_on: [],
    workflow: input.workflow,
    contract_version: 1,
    contract: {
      goal: input.goal,
      end: input.end,
      accept_cmd: input.acceptCmd,
      accept_files_hash: input.acceptFilesHash ?? "pending",
      scope: input.scope,
      ...(input.requireReview !== undefined ? { require_review: input.requireReview } : {}),
      deliver: { mode: "merge_main", cmd: null },
      human_accept: false,
      external_actions: "ask",
    },
    limits: { retries_per_stage: 4, review_rounds: 4, advisor_calls: 2, max_tokens: 5_000_000 },
    created_at: now,
    updated_at: now,
  });
}

export function makeSeqParallelMockBackend(input: {
  getServer: () => KilndServer;
  baseCommit: string;
  uiTaskId: string;
}) {
  const state = {
    uiVerifierRuns: 0,
    uiReviewerRuns: 0,
    uiObservedOverlap: false,
    beObservedOverlap: false,
  };
  let uiActiveVerifier = false;
  let beActiveVerifier = false;
  let beActiveReviewer = false;
  let releaseBeAccept!: () => void;
  const beAcceptGate = new Promise<void>((r) => {
    releaseBeAccept = r;
  });

  const caps: BackendCapabilities = {
    interactiveChat: true,
    approvals: false,
    mcpInjection: false,
    usageCacheBreakdown: true,
    interrupt: true,
    readOnlySandbox: true,
    warmSessionReuse: false,
  };

  const backend: ExecutionBackend = {
    backendId: "mock-seq",
    async listAgents() {
      return ["codex", "claude", "pi"].map((id) => ({
        id,
        label: id,
        capabilities: caps,
        modes: [],
        defaultModeId: null,
      }));
    },
    async listModels() {
      return [
        { id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] },
        { id: "claude-sonnet", label: "Sonnet", thinkingOptions: [] },
        { id: "fast-exec", label: "Fast", thinkingOptions: [] },
      ];
    },
    async capabilities() {
      return caps;
    },
    async start(spec: BackendRunSpec): Promise<SessionRef> {
      return {
        backendId: "mock-seq",
        sessionId: `${spec.runId}-s`,
        meta: { taskId: spec.taskId, role: spec.role, runId: spec.runId, cwd: spec.cwd },
      };
    },
    async send() {},
    async *events(ref: SessionRef): AsyncIterable<RunEvent> {
      const server = input.getServer();
      const meta = ref.meta as { taskId: string; role: string; runId: string; cwd: string };
      const dirName = findRunDir(server, meta.taskId, meta.runId);
      const rPath = server.store.paths.receiptMd(meta.taskId, dirName);
      const isUi = meta.taskId === input.uiTaskId;
      if (meta.role === "advisor") {
        writeFileAtomic(
          rPath,
          `---\nrun_id: "${meta.runId}"\ncontract_version: 1\noutcome: resolved\nchosen_approach: "Proceed"\n---\n## 技术取舍\nok\n## 授权裁决\nok\n`,
        );
      } else if (meta.role === "worker") {
        const target = isUi ? "apps/web/src/views/ChartView.tsx" : "src/app.ts";
        fs.writeFileSync(path.join(meta.cwd, target), `export const updated = "${meta.runId}";\n`);
        writeFileAtomic(
          resolveWorkerDropboxReceiptPath(server.store, meta.runId),
          workerReceipt(meta.runId, input.baseCommit, [target]),
        );
      } else if (meta.role === "verifier") {
        if (isUi) {
          state.uiVerifierRuns += 1;
          uiActiveVerifier = true;
          await new Promise((r) => setTimeout(r, 30));
          writeFileAtomic(
            rPath,
            verifierReceipt(meta.runId, state.uiVerifierRuns === 1 ? "fail" : "pass"),
          );
          uiActiveVerifier = false;
        } else {
          beActiveVerifier = true;
          if (beActiveReviewer) state.beObservedOverlap = true;
          await Promise.race([beAcceptGate, new Promise((r) => setTimeout(r, 1_000))]);
          if (beActiveReviewer) state.beObservedOverlap = true;
          writeFileAtomic(rPath, verifierReceipt(meta.runId, "pass"));
          beActiveVerifier = false;
        }
      } else if (meta.role === "reviewer") {
        if (isUi) {
          state.uiReviewerRuns += 1;
          if (uiActiveVerifier) state.uiObservedOverlap = true;
        } else {
          beActiveReviewer = true;
          if (beActiveVerifier) {
            state.beObservedOverlap = true;
            releaseBeAccept();
          }
        }
        writeFileAtomic(
          rPath,
          `---\nrun_id: "${meta.runId}"\ncontract_version: 1\nreviewed_ref: HEAD\nverdict: pass\np0: 0\np1: 0\np2: 0\n---\n## 结论\npass\n## 缺陷清单\n无\n## 测试真实性与复现核查\nok\n`,
        );
        if (!isUi) beActiveReviewer = false;
      }
      yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
    },
    async cancel() {},
    async probe() {
      return { alive: false, status: "running" as const };
    },
    async liveViewUrl() {
      return null;
    },
    onApproval() {
      return () => {};
    },
    async answer() {},
    async dispose() {},
  };

  return { backend, state };
}

export function mkTempRoot(prefix: string, registry: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registry.push(dir);
  return dir;
}

export function initSpaceAndConfigs(
  server: KilndServer,
  repoPath: string,
  backendId = "fake",
  maxConcurrentSlots = 4,
): void {
  server.store.writeSpace({
    schema_version: 1,
    id: "kiln",
    name: "Kiln",
    repo_path: repoPath,
    default_branch: "main",
    copy_untracked: [],
    clone_deps: [],
    freeze_patterns: [],
  });
  server.store.writeConfig("limits", makeLimits({ max_concurrent_slots: maxConcurrentSlots }));
  server.store.writeConfig("roster", makeRoster(backendId));
}

export async function submitMcpReceipt(
  server: KilndServer,
  backend: FakeBackend,
  runId: string,
  markdown: string,
): Promise<number> {
  const token =
    backend.getRecordedSpecs().find((s) => s.runId === runId)?.mcpServers?.[0]?.env
      ?.KILN_RUN_TOKEN ?? "";
  const res = await server.invokeMcpRpc({
    method: "POST",
    url: "/rpc/mcp/wb_submit_receipt",
    headers: { Authorization: `Bearer ${token}` },
    rawBody: JSON.stringify({ markdown }),
  });
  return res.status;
}
