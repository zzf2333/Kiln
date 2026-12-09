import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const CHECKER_PATH = path.join(REPO_ROOT, "scripts", "check-dead-code.mjs");

type DeadCodeChecker = {
  runDeadCodeCheck: (
    rootDir: string,
    options?: {
      legacyOrphanAllowlist?: string[];
      legacyExportAllowlist?: string[];
    },
  ) => string[];
};

const { runDeadCodeCheck } = (await import(pathToFileURL(CHECKER_PATH).href)) as DeadCodeChecker;

const tempDirs: string[] = [];

function makeCleanSkeletonRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-dead-code-"));
  tempDirs.push(dir);
  for (const rel of [
    "packages/protocol/src",
    "packages/kernel/src",
    "packages/mcp/src",
    "packages/cli/src",
    "apps/web/src",
    "apps/desktop/src",
    "scripts",
  ]) {
    fs.mkdirSync(path.join(dir, rel), { recursive: true });
  }
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "fake-kiln", scripts: { check: "echo ok", test: "echo ok" } }) + "\n",
  );
  fs.writeFileSync(
    path.join(dir, "AGENTS.md"),
    "- Commands: `pnpm check`, `pnpm test`\n- Script: `scripts/ok.mjs`\n",
  );
  fs.writeFileSync(path.join(dir, "REVIEW.md"), "# Review\n");
  fs.writeFileSync(path.join(dir, "scripts/ok.mjs"), "export const ok = 1;\n");

  fs.writeFileSync(path.join(dir, "packages/protocol/src/index.ts"), "export const P = 1;\n");
  fs.writeFileSync(path.join(dir, "packages/protocol/src/web.ts"), "export const PW = 1;\n");
  fs.writeFileSync(path.join(dir, "packages/kernel/src/index.ts"), "export const K = 1;\n");
  fs.writeFileSync(path.join(dir, "packages/mcp/src/index.ts"), "export const M = 1;\n");
  fs.writeFileSync(path.join(dir, "packages/mcp/src/bin.ts"), "export const MB = 1;\n");
  fs.writeFileSync(path.join(dir, "packages/cli/src/index.ts"), "export const C = 1;\n");
  fs.writeFileSync(path.join(dir, "packages/cli/src/bin.ts"), "export const CB = 1;\n");
  fs.writeFileSync(
    path.join(dir, "apps/web/src/helper.ts"),
    "export function usedHelper() { return 1; }\n",
  );
  fs.writeFileSync(
    path.join(dir, "apps/web/src/main.tsx"),
    'import { usedHelper } from "./helper.js";\nexport const v = usedHelper();\n',
  );
  fs.writeFileSync(path.join(dir, "apps/desktop/src/main.ts"), "export const D = 1;\n");
  fs.writeFileSync(path.join(dir, "apps/desktop/src/preload.ts"), "export const DP = 1;\n");
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("scripts/check-dead-code.mjs ratchet enforcement", () => {
  it("passes cleanly on the real Kiln repository via API and CLI", () => {
    expect(runDeadCodeCheck(REPO_ROOT)).toEqual([]);
    const stdout = execFileSync(process.execPath, [CHECKER_PATH, "--root", REPO_ROOT], {
      encoding: "utf8",
    });
    expect(stdout).toContain("Dead-code check passed.");
  });

  it("fails red on orphan files, dead app exports, stale allowlists, and dead doc refs, then passes once fixed", () => {
    const dir = makeCleanSkeletonRepo();
    const opts = { legacyOrphanAllowlist: [], legacyExportAllowlist: [] };
    expect(runDeadCodeCheck(dir, opts)).toEqual([]);

    // Red 1: orphan source file
    fs.writeFileSync(
      path.join(dir, "apps/web/src/DeadWidget.tsx"),
      "export const DeadWidget = () => null;\n",
    );
    const vOrphan = runDeadCodeCheck(dir, opts);
    expect(
      vOrphan.some((v) => v.includes("[orphan-source-file]") && v.includes("DeadWidget.tsx")),
    ).toBe(true);

    // Red 2: dead exported function in reachable file
    fs.appendFileSync(
      path.join(dir, "apps/web/src/helper.ts"),
      "export function unusedHelper() { return 2; }\n",
    );
    const vExport = runDeadCodeCheck(dir, opts);
    expect(vExport.some((v) => v.includes("[dead-app-export]") && v.includes("unusedHelper"))).toBe(
      true,
    );

    // Red 3: stale allowlist entries
    const vStale = runDeadCodeCheck(dir, {
      legacyOrphanAllowlist: ["apps/web/src/NonExistent.tsx"],
      legacyExportAllowlist: ["apps/web/src/helper.ts:usedHelper"],
    });
    expect(vStale.filter((v) => v.includes("[stale-allowlist]")).length).toBe(2);

    // Red 4: dead doc path and unknown pnpm script
    fs.writeFileSync(
      path.join(dir, "AGENTS.md"),
      "- Commands: `pnpm nope-cmd`\n- Script: `scripts/ghost.mjs`\n",
    );
    const vDoc = runDeadCodeCheck(dir, opts);
    expect(vDoc.some((v) => v.includes("[doc-dead-ref]") && v.includes("scripts/ghost.mjs"))).toBe(
      true,
    );
    expect(vDoc.some((v) => v.includes("[doc-dead-ref]") && v.includes("pnpm nope-cmd"))).toBe(
      true,
    );

    // Fix all 4 back to green
    fs.rmSync(path.join(dir, "apps/web/src/DeadWidget.tsx"));
    fs.writeFileSync(
      path.join(dir, "apps/web/src/helper.ts"),
      "export function usedHelper() { return 1; }\n",
    );
    fs.writeFileSync(
      path.join(dir, "AGENTS.md"),
      "- Commands: `pnpm check`\n- Script: `scripts/ok.mjs`\n",
    );
    expect(runDeadCodeCheck(dir, opts)).toEqual([]);
  });
});
