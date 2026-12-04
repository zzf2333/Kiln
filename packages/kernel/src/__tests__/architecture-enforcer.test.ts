import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const CHECKER_PATH = path.join(REPO_ROOT, "scripts", "check-architecture.mjs");

const tempDirs: string[] = [];

function makeFakeRepoFromCleanSkeleton(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-arch-check-"));
  tempDirs.push(dir);
  for (const rel of [
    "packages/protocol/src",
    "packages/kernel/src/store",
    "packages/kernel/src/state",
    "packages/kernel/src/server",
    "packages/kernel/src/backend",
    "packages/mcp/src",
    "packages/cli/src",
    "apps/web/src",
    "apps/desktop/src",
    "packaging/homebrew/Formula",
    "packaging/homebrew/Casks",
  ]) {
    fs.mkdirSync(path.join(dir, rel), { recursive: true });
  }
  const version = "0.0.11";
  for (const pkg of [
    "packages/protocol/package.json",
    "packages/kernel/package.json",
    "packages/mcp/package.json",
    "packages/cli/package.json",
    "apps/web/package.json",
    "apps/desktop/package.json",
  ]) {
    fs.writeFileSync(path.join(dir, pkg), JSON.stringify({ name: pkg, version }) + "\n");
  }
  fs.writeFileSync(path.join(dir, "packages/protocol/src/constants.ts"), "export const X = 1;\n");
  fs.writeFileSync(path.join(dir, "packages/protocol/src/pricing.ts"), "export const P = 1;\n");
  fs.writeFileSync(
    path.join(dir, "packages/protocol/src/workflow-core.ts"),
    "export const W = 1;\n",
  );
  fs.writeFileSync(
    path.join(dir, "packages/protocol/src/api.ts"),
    "export function extractLocalPreviewUrls() { return []; }\n",
  );
  fs.writeFileSync(
    path.join(dir, "packages/protocol/src/web.ts"),
    'export * from "./constants.js";\nexport { extractLocalPreviewUrls } from "./api.js";\nexport type * from "./card.js";\n',
  );
  fs.writeFileSync(
    path.join(dir, "packages/kernel/src/index.ts"),
    `export const KERNEL_VERSION = "${version}";\n`,
  );
  fs.writeFileSync(
    path.join(dir, "packages/kernel/src/server/daemon.ts"),
    `export const DEFAULT_SERVER_VERSION = "${version}";\n`,
  );
  fs.writeFileSync(
    path.join(dir, "packages/kernel/src/server/http-api.ts"),
    `const version = deps.version ?? "${version}";\n`,
  );
  fs.writeFileSync(
    path.join(dir, "packages/mcp/src/server.ts"),
    `version: options.version ?? "${version}",\n`,
  );
  fs.writeFileSync(
    path.join(dir, "packages/cli/src/commands.ts"),
    `const CLI_VERSION = "${version}";\n`,
  );
  fs.writeFileSync(
    path.join(dir, "apps/desktop/src/daemon-client.ts"),
    `export function resolveDesktopVersion(fallback = "${version}") { return fallback; }\n`,
  );
  fs.writeFileSync(
    path.join(dir, "packages/kernel/src/backend/acp-backend.ts"),
    `clientInfo: { name: "kiln", version: "${version}" },\n`,
  );
  fs.writeFileSync(
    path.join(dir, "packages/kernel/src/backend/codex-app-server.ts"),
    `clientInfo: { name: "kiln", version: "${version}" },\n`,
  );
  fs.writeFileSync(
    path.join(dir, "packaging/homebrew/Formula/kiln.rb"),
    `  version "${version}"\n`,
  );
  fs.writeFileSync(
    path.join(dir, "packaging/homebrew/Casks/kiln-app.rb"),
    `  version "${version}"\n`,
  );
  fs.writeFileSync(
    path.join(dir, "apps/web/src/app.tsx"),
    'import type { TaskCard } from "@kiln/protocol/web";\nexport const App = () => null;\n',
  );
  fs.writeFileSync(
    path.join(dir, "packages/mcp/src/client.ts"),
    'import net from "node:net";\nexport { net };\n',
  );
  fs.writeFileSync(
    path.join(dir, "packages/kernel/src/store/fs-atomic.ts"),
    'import fs from "node:fs";\nexport function writeFileAtomic(p: string, c: string) { fs.writeFileSync(p, c); }\n',
  );
  fs.writeFileSync(
    path.join(dir, "packages/kernel/src/server/tui-launcher.ts"),
    'import fs from "node:fs";\nexport function writeSh(p: string, s: string) { fs.writeFileSync(p, s); }\n',
  );
  return dir;
}

function runChecker(rootDir: string): { code: number; output: string } {
  try {
    const stdout = execFileSync(process.execPath, [CHECKER_PATH, "--root", rootDir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, output: stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, output: `${e.stdout ?? ""}\n${e.stderr ?? ""}` };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("scripts/check-architecture.mjs mechanical invariant enforcement", () => {
  it("passes cleanly on the real Kiln repository and clean synthetic skeletons", () => {
    const real = runChecker(REPO_ROOT);
    expect(real.code).toBe(0);
    const cleanFake = runChecker(makeFakeRepoFromCleanSkeleton());
    expect(cleanFake.code).toBe(0);
  });

  it("rejects each class of mechanical boundary violation (protocol, web, mcp, sdk, atomic write, version parity)", () => {
    // 1. protocol importing node:* built-ins
    const r1 = makeFakeRepoFromCleanSkeleton();
    fs.writeFileSync(
      path.join(r1, "packages/protocol/src/bad.ts"),
      'import fs from "node:fs";\nexport { fs };\n',
    );
    const c1 = runChecker(r1);
    expect(c1.code).not.toBe(0);
    expect(c1.output).toContain("protocol-pure");

    // 2. protocol/web importing zod or re-exporting runtime schemas
    const r2 = makeFakeRepoFromCleanSkeleton();
    fs.writeFileSync(path.join(r2, "packages/protocol/src/web.ts"), 'export * from "./card.js";\n');
    const c2 = runChecker(r2);
    expect(c2.code).not.toBe(0);
    expect(c2.output).toContain("protocol-web-zero-zod");

    // 3. apps/web importing @kiln/kernel or node:*
    const r3 = makeFakeRepoFromCleanSkeleton();
    fs.writeFileSync(
      path.join(r3, "apps/web/src/bad.ts"),
      'import { x } from "@kiln/kernel";\nexport { x };\n',
    );
    const c3 = runChecker(r3);
    expect(c3.code).not.toBe(0);
    expect(c3.output).toContain("web-dependency-boundary");

    // 4. packages/mcp importing node:sqlite or calling writeFileSync
    const r4 = makeFakeRepoFromCleanSkeleton();
    fs.writeFileSync(
      path.join(r4, "packages/mcp/src/bad.ts"),
      'import { DatabaseSync } from "node:sqlite";\nexport { DatabaseSync };\n',
    );
    const c4 = runChecker(r4);
    expect(c4.code).not.toBe(0);
    expect(c4.output).toContain("mcp-no-direct-persistence");

    // 5a. SDK leakage outside kernel/src/backend/
    const r5a = makeFakeRepoFromCleanSkeleton();
    fs.writeFileSync(
      path.join(r5a, "packages/kernel/src/server/bad-sdk.ts"),
      'import { Client } from "@agentclientprotocol/sdk";\nexport { Client };\n',
    );
    const c5a = runChecker(r5a);
    expect(c5a.code).not.toBe(0);
    expect(c5a.output).toContain("sdk-isolation");

    // 5b. unatomic fs.writeFileSync / truncateSync / appendFileSync in store/state/server
    const r5b = makeFakeRepoFromCleanSkeleton();
    fs.writeFileSync(
      path.join(r5b, "packages/kernel/src/store/bad-write.ts"),
      'import fs from "node:fs";\nfs.writeFileSync("card.yaml", "x");\n',
    );
    const c5b = runChecker(r5b);
    expect(c5b.code).not.toBe(0);
    expect(c5b.output).toContain("atomic-persistence");

    const r5c = makeFakeRepoFromCleanSkeleton();
    fs.writeFileSync(
      path.join(r5c, "packages/kernel/src/state/bad-truncate.ts"),
      'import fs from "node:fs";\nfs.truncateSync("events.ndjson", 0);\n',
    );
    const c5c = runChecker(r5c);
    expect(c5c.code).not.toBe(0);
    expect(c5c.output).toContain("atomic-persistence");

    // 5d. direct SQLite transactions/queries inside kernel/src/server/ bypassing store/state
    const r5d = makeFakeRepoFromCleanSkeleton();
    fs.writeFileSync(
      path.join(r5d, "packages/kernel/src/server/bad-sqlite.ts"),
      "export function bad(store: { sqlite: { transaction: (fn: () => void) => void } }) {\n  store.sqlite.transaction(() => {});\n}\n",
    );
    const c5d = runChecker(r5d);
    expect(c5d.code).not.toBe(0);
    expect(c5d.output).toContain("server-no-direct-sqlite");

    // 5e. agent proposal paths (mcp-rpc.ts / chat.ts) cannot invoke scheduler/task-ignition APIs
    const r5e = makeFakeRepoFromCleanSkeleton();
    fs.writeFileSync(
      path.join(r5e, "packages/kernel/src/server/mcp-rpc.ts"),
      "export function bad(onTaskQueued: () => void) { onTaskQueued(); }\n",
    );
    const c5e = runChecker(r5e);
    expect(c5e.code).not.toBe(0);
    expect(c5e.output).toContain("agent-no-auto-ignition");

    // 6. version mismatch
    const r6 = makeFakeRepoFromCleanSkeleton();
    fs.writeFileSync(
      path.join(r6, "packages/cli/src/commands.ts"),
      'const CLI_VERSION = "0.0.10";\n',
    );
    const c6 = runChecker(r6);
    expect(c6.code).not.toBe(0);
    expect(c6.output).toContain("version-parity");
  });
});
