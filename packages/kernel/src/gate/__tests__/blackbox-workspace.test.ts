import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskCardSchema, type TaskCard } from "@kiln/protocol";
import { KilnStore, writeFileAtomic } from "../../store/index.js";
import {
  cleanupVerifierBlackboxWorkspace,
  prepareVerifierBlackboxWorkspace,
} from "../blackbox-workspace.js";
import { buildHandoffPayload } from "../../server/orchestrator-handoff.js";

function makeCard(id: string): TaskCard {
  const now = new Date().toISOString();
  return TaskCardSchema.parse({
    schema_version: 1,
    id,
    title: `Blackbox Task ${id}`,
    space: "demo",
    priority: "P2",
    track: "L2",
    workspace_mode: "git_worktree",
    contract_version: 1,
    contract: {
      goal: "Verify black-box isolation",
      end: "Public artifacts pass blackbox checks",
      accept_cmd: "node dist/index.js",
      accept_files_hash: "sha256:00000000000000000000000000000000",
      scope: ["src/**", "dist/**", "package.json"],
      require_review: true,
      deliver: { mode: "merge_main", cmd: null },
    },
    limits: {
      retries_per_stage: 2,
      review_rounds: 3,
      advisor_calls: 1,
      max_tokens: 100_000,
    },
    created_at: now,
    updated_at: now,
  });
}

describe("B1 physical black-box verifier workspace and zero PLAN.md leak", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    while (tempRoots.length > 0) {
      fs.rmSync(tempRoots.pop()!, { recursive: true, force: true });
    }
  });

  it("materializes blackbox_cwd without src/tests/.git/*.map, rewrites examples, and preserves real node_modules on cleanup", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-b1-ws-"));
    tempRoots.push(root);

    const worktreePath = path.join(root, "worktree");
    const runDirPath = path.join(root, "runs", "004-accept");
    fs.mkdirSync(path.join(worktreePath, ".git"), { recursive: true });
    fs.mkdirSync(path.join(worktreePath, "src", "__tests__"), { recursive: true });
    fs.mkdirSync(path.join(worktreePath, "dist"), { recursive: true });
    fs.mkdirSync(path.join(worktreePath, "examples"), { recursive: true });
    fs.mkdirSync(path.join(worktreePath, "node_modules", "fake-dep"), { recursive: true });

    fs.writeFileSync(path.join(worktreePath, ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(
      path.join(worktreePath, "package.json"),
      '{"name":"demo","version":"1.0.0"}\n',
    );
    fs.writeFileSync(path.join(worktreePath, "README.md"), "# Demo Package\n");
    fs.writeFileSync(path.join(worktreePath, "src", "secret.ts"), "export const secret = 42;\n");
    fs.writeFileSync(
      path.join(worktreePath, "src", "__tests__", "secret.test.ts"),
      "export const testCase = true;\n",
    );
    fs.writeFileSync(
      path.join(worktreePath, "dist", "index.js"),
      "export function run() { return 42; }\n",
    );
    fs.writeFileSync(path.join(worktreePath, "dist", "index.js.map"), '{"version":3}\n');
    fs.writeFileSync(
      path.join(worktreePath, "examples", "demo.ts"),
      'import { run } from "../src/index.ts";\nimport { helper } from "../src/util";\nconsole.log(run, helper);\n',
    );
    fs.mkdirSync(path.join(worktreePath, "docs"), { recursive: true });
    fs.symlinkSync(
      path.join(worktreePath, "src"),
      path.join(worktreePath, "docs", "leak-src"),
      "dir",
    );
    fs.symlinkSync(
      path.join(worktreePath, "src", "secret.ts"),
      path.join(worktreePath, "docs", "leak-file.ts"),
      "file",
    );
    fs.symlinkSync(path.join(worktreePath), path.join(worktreePath, "docs", "cycle-up"), "dir");
    fs.symlinkSync(
      path.join(worktreePath, "examples", "demo.ts"),
      path.join(worktreePath, "examples", "alias.ts"),
      "file",
    );
    fs.writeFileSync(
      path.join(worktreePath, "node_modules", "fake-dep", "index.js"),
      "module.exports = 'real-dep';\n",
    );

    const prep = prepareVerifierBlackboxWorkspace({
      worktreePath,
      runDirPath,
      acceptEntryKind: "none",
    });

    expect(prep.isolated).toBe(true);
    expect(prep.cwd).toBe(path.join(runDirPath, "blackbox_cwd"));
    expect(fs.existsSync(path.join(prep.cwd, "package.json"))).toBe(true);
    expect(fs.existsSync(path.join(prep.cwd, "README.md"))).toBe(true);
    expect(fs.existsSync(path.join(prep.cwd, "dist", "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(prep.cwd, "dist", "index.js.map"))).toBe(false);
    expect(fs.existsSync(path.join(prep.cwd, "src"))).toBe(false);
    expect(fs.existsSync(path.join(prep.cwd, "docs", "leak-src"))).toBe(false);
    expect(fs.existsSync(path.join(prep.cwd, "docs", "leak-file.ts"))).toBe(false);
    expect(fs.existsSync(path.join(prep.cwd, "docs", "cycle-up"))).toBe(false);
    expect(fs.existsSync(path.join(prep.cwd, ".git"))).toBe(false);

    const rewrittenExample = fs.readFileSync(path.join(prep.cwd, "examples", "demo.ts"), "utf8");
    const rewrittenAlias = fs.readFileSync(path.join(prep.cwd, "examples", "alias.ts"), "utf8");
    expect(rewrittenExample).toContain('from "../dist/index.js"');
    expect(rewrittenExample).toContain('from "../dist/util.js"');
    expect(rewrittenAlias).toContain('from "../dist/index.js"');
    expect(rewrittenExample).not.toContain("../src/");

    expect(fs.lstatSync(path.join(prep.cwd, "node_modules")).isSymbolicLink()).toBe(true);
    expect(
      fs.readFileSync(path.join(prep.cwd, "node_modules", "fake-dep", "index.js"), "utf8"),
    ).toContain("real-dep");

    cleanupVerifierBlackboxWorkspace(runDirPath);
    expect(fs.existsSync(prep.cwd)).toBe(false);
    expect(fs.existsSync(path.join(worktreePath, "node_modules", "fake-dep", "index.js"))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(worktreePath, "src", "secret.ts"))).toBe(true);
  });

  it("falls back to worktreePath when no built artifacts exist or when accept entry is non-none", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-b1-fb-"));
    tempRoots.push(root);
    const worktreePath = path.join(root, "worktree");
    const runDirPath = path.join(root, "runs", "004-accept");
    fs.mkdirSync(path.join(worktreePath, "src"), { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "package.json"), '{"name":"plain"}\n');
    fs.writeFileSync(path.join(worktreePath, "src", "app.js"), "console.log('ok');\n");

    const plainRes = prepareVerifierBlackboxWorkspace({
      worktreePath,
      runDirPath,
      acceptEntryKind: "none",
    });
    expect(plainRes).toEqual({ cwd: worktreePath, isolated: false });

    fs.mkdirSync(path.join(worktreePath, "dist"), { recursive: true });
    fs.writeFileSync(path.join(worktreePath, "dist", "index.js"), "export {};\n");
    const httpRes = prepareVerifierBlackboxWorkspace({
      worktreePath,
      runDirPath,
      acceptEntryKind: "http_server",
    });
    expect(httpRes).toEqual({ cwd: worktreePath, isolated: false });
  });

  it("omits PLAN.md pointer from accept HANDOFF.md while surfacing blackbox isolation notice", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-b1-handoff-"));
    tempRoots.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const store = new KilnStore({ kilnHome });
    const card = makeCard("t-b1-handoff");
    store.createTask(card, "Spec body");
    writeFileAtomic(
      store.paths.planMd(card.id),
      "# Internal Plan Secret\nDo not leak to verifier.\n",
    );

    const blackboxCwd = path.join(root, "blackbox_cwd");
    fs.mkdirSync(blackboxCwd, { recursive: true });
    const handoff = buildHandoffPayload({
      store,
      card,
      runId: "run-b1-acc-1",
      runDirName: "004-accept",
      stage: "accept",
      round: 1,
      role: "verifier",
      cwd: blackboxCwd,
      mcpEnabled: true,
      acceptEnvContext: {
        entryKind: "none",
        evidenceDir: store.paths.runEvidenceDir(card.id, "004-accept"),
        blackboxIsolated: true,
      },
    });

    expect(handoff.fullMarkdown).not.toContain("PLAN.md");
    expect(handoff.fullMarkdown).toContain("物理黑盒隔离视图已启用");
    expect(handoff.fullMarkdown).toContain("不含 `src/` 与单元测试");
  });
});
