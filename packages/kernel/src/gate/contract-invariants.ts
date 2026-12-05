import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ContractInvariants } from "@kiln/protocol";
import { buildSanitizedEnv } from "./command-runner.js";

const execFileAsync = promisify(execFile);
const DEP_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

export interface EvaluateContractInvariantsInput {
  worktreePath: string;
  inputRef: string;
  changedPaths: readonly string[];
  invariants?: ContractInvariants;
}

export interface EvaluateContractInvariantsResult {
  invariantsOk: boolean;
  failures: string[];
}

async function runGitSafe(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    env: buildSanitizedEnv(),
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

function isProdSrcPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  if (!/(?:^|\/)src\//.test(norm)) return false;
  if (/(?:^|\/)__tests__\//.test(norm)) return false;
  if (/\.(?:test|spec)\.[^./]+$/i.test(norm)) return false;
  return true;
}

function isTestFilePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  return (
    /(?:^|\/)__tests__\/.*\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(norm) ||
    /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(norm)
  );
}

function countFileLines(filePath: string): number {
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length === 0) return 0;
    let lines = 0;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 0x0a) lines += 1;
    }
    return buf[buf.length - 1] === 0x0a ? lines : lines + 1;
  } catch {
    return 0;
  }
}

function collectDependencyKeys(pkgJsonText: string): Set<string> {
  const keys = new Set<string>();
  try {
    const parsed = JSON.parse(pkgJsonText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return keys;
    for (const sec of DEP_SECTIONS) {
      const obj = parsed[sec];
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      for (const depName of Object.keys(obj as Record<string, unknown>)) {
        keys.add(`${sec}:${depName}`);
      }
    }
  } catch {
    // malformed package.json checked elsewhere
  }
  return keys;
}

const TAUTOLOGY_EXPECT_RE =
  /\bexpect\s*\(\s*(true|false|null|undefined|-?\d+(?:\.\d+)?|(["'])(?:\\.|[^\\])*?\2)\s*\)\s*\.\s*(?:not\s*\.\s*)?(?:toBe|toEqual|toStrictEqual|toBeTruthy|toBeFalsy)\s*\(([^)]*)\)/g;
const ANY_ASSERT_RE = /\b(?:expect|assert)\s*(?:\(|\.)|\.should\b/;

function skipCommentOrString(source: string, i: number): number | null {
  const ch = source[i]!;
  if (ch === "/" && source[i + 1] === "/") {
    const nl = source.indexOf("\n", i + 2);
    return nl === -1 ? source.length - 1 : nl;
  }
  if (ch === "/" && source[i + 1] === "*") {
    const end = source.indexOf("*/", i + 2);
    return end === -1 ? source.length - 1 : end + 1;
  }
  if (ch === '"' || ch === "'" || ch === "`") {
    let j = i + 1;
    while (j < source.length) {
      if (source[j] === "\\" && j + 1 < source.length) {
        j += 2;
        continue;
      }
      if (source[j] === ch) return j;
      j += 1;
    }
    return source.length - 1;
  }
  return null;
}

function findMatchingParen(source: string, openIdx: number): number {
  let depth = 1;
  for (let i = openIdx + 1; i < source.length; i += 1) {
    const skipped = skipCommentOrString(source, i);
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    if (source[i] === "(") depth += 1;
    else if (source[i] === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function stripCommentsFromCode(source: string): string {
  let out = "";
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl === -1 ? source.length - 1 : nl - 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length - 1 : end + 1;
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const endStr = skipCommentOrString(source, i)!;
      out += source.slice(i, endStr + 1);
      i = endStr;
      continue;
    }
    out += ch;
  }
  return out;
}

function scanVacuousTestsInSource(source: string): string[] {
  const code = stripCommentsFromCode(source);
  const vacuousTitles: string[] = [];
  const callRe = /\b(it|test)\s*(?:\.\s*(only|concurrent|each|for|skip|todo))?\s*(?=\(|`)/g;
  let match: RegExpExecArray | null;

  while ((match = callRe.exec(code)) !== null) {
    let prevIdx = match.index - 1;
    while (prevIdx >= 0 && /\s/.test(code[prevIdx]!)) prevIdx -= 1;
    if (prevIdx >= 0 && code[prevIdx] === ".") continue;

    const modifier = match[2];
    if (modifier === "skip" || modifier === "todo") continue;

    let openCallParen = match.index + match[0].length;
    if (modifier === "each" || modifier === "for") {
      if (code[openCallParen] === "`") {
        const endTpl = skipCommentOrString(code, openCallParen);
        if (endTpl === null) continue;
        openCallParen = endTpl + 1;
      } else if (code[openCallParen] === "(") {
        const endEach = findMatchingParen(code, openCallParen);
        if (endEach === -1) continue;
        openCallParen = endEach + 1;
      }
      while (openCallParen < code.length && /\s/.test(code[openCallParen]!)) openCallParen += 1;
      if (code[openCallParen] !== "(") continue;
    } else if (code[openCallParen] !== "(") {
      continue;
    }

    const closeCallParen = findMatchingParen(code, openCallParen);
    if (closeCallParen === -1) continue;

    let cursor = openCallParen + 1;
    while (cursor < closeCallParen && /\s/.test(code[cursor]!)) cursor += 1;
    let title = `line ${code.slice(0, match.index).split("\n").length}`;
    const q = code[cursor];
    if (q === '"' || q === "'" || q === "`") {
      const endQ = skipCommentOrString(code, cursor) ?? cursor;
      title = code.slice(cursor + 1, endQ).slice(0, 60) || title;
    }

    // Locate the top-level test callback argument (skip options objects `{ timeout }`).
    let parenDepth = 0;
    let braceDepth = 0;
    let bodyStart = -1;
    let bodyEnd = -1;
    for (let i = openCallParen + 1; i < closeCallParen; i += 1) {
      const skipped = skipCommentOrString(code, i);
      if (skipped !== null) {
        i = skipped;
        continue;
      }
      const ch = code[i]!;
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") parenDepth -= 1;
      else if (ch === "{") {
        if (braceDepth === 0 && parenDepth === 0) {
          const prefix = code.slice(openCallParen + 1, i);
          if (/=>\s*$|function\b[^;]*\)\s*$/.test(prefix)) {
            bodyStart = i;
          }
        }
        braceDepth += 1;
      } else if (ch === "}") {
        braceDepth -= 1;
        if (braceDepth === 0 && parenDepth === 0 && bodyStart !== -1) {
          bodyEnd = i;
        }
      }
    }
    if (bodyStart === -1 || bodyEnd === -1) {
      const argsTail = code.slice(openCallParen + 1, closeCallParen);
      if (!/=>/.test(argsTail) || !ANY_ASSERT_RE.test(argsTail.replace(TAUTOLOGY_EXPECT_RE, ""))) {
        if (/=>/.test(argsTail)) vacuousTitles.push(title);
      }
      continue;
    }

    const body = code.slice(bodyStart + 1, bodyEnd);
    const stripped = body.replace(TAUTOLOGY_EXPECT_RE, "");
    if (!ANY_ASSERT_RE.test(stripped)) {
      vacuousTitles.push(title);
    }
  }
  return vacuousTitles;
}

/**
 * Evaluates declarative 0-Token `contract.invariants` against `inputRef..workingTree`.
 */
export async function evaluateContractInvariants(
  input: EvaluateContractInvariantsInput,
): Promise<EvaluateContractInvariantsResult> {
  const inv = input.invariants;
  if (
    !inv ||
    (inv.max_src_net_loc_delta === undefined &&
      !inv.forbid_new_dependencies &&
      !inv.forbid_vacuous_tests)
  ) {
    return { invariantsOk: true, failures: [] };
  }

  const failures: string[] = [];

  if (inv.max_src_net_loc_delta !== undefined) {
    let netDelta = 0;
    const numstat = await runGitSafe(input.worktreePath, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--no-renames",
      "--numstat",
      "-z",
      input.inputRef,
    ]).catch(() => "");
    for (const entry of numstat.split("\0")) {
      if (!entry.trim()) continue;
      const parts = entry.split("\t");
      if (parts.length < 3) continue;
      const [addedRaw, deletedRaw, ...rest] = parts;
      const filePath = rest.join("\t");
      if (!isProdSrcPath(filePath)) continue;
      const added = Number(addedRaw);
      const deleted = Number(deletedRaw);
      if (Number.isFinite(added) && Number.isFinite(deleted)) {
        netDelta += added - deleted;
      }
    }

    const untrackedRaw = await runGitSafe(input.worktreePath, [
      "-c",
      "core.quotePath=false",
      "status",
      "--porcelain=v1",
      "-z",
      "-uall",
    ]).catch(() => "");
    for (const entry of untrackedRaw.split("\0")) {
      if (!entry.startsWith("?? ")) continue;
      const rel = entry.slice(3);
      if (!isProdSrcPath(rel)) continue;
      netDelta += countFileLines(path.join(input.worktreePath, rel));
    }

    if (netDelta > inv.max_src_net_loc_delta) {
      const signed = netDelta > 0 ? `+${netDelta}` : String(netDelta);
      failures.push(
        `src 净增行数 (${signed}) 超过契约上限 invariants.max_src_net_loc_delta (${inv.max_src_net_loc_delta})`,
      );
    }
  }

  if (inv.forbid_new_dependencies) {
    const pkgPaths = input.changedPaths.filter((p) => /(?:^|\/)package\.json$/i.test(p));
    for (const rel of pkgPaths) {
      const diskPath = path.join(input.worktreePath, rel);
      if (!fs.existsSync(diskPath)) continue;
      const curText = fs.readFileSync(diskPath, "utf8");
      const baseText = await runGitSafe(input.worktreePath, [
        "show",
        `${input.inputRef}:${rel}`,
      ]).catch(() => "{}");
      const curDeps = collectDependencyKeys(curText);
      const baseDeps = collectDependencyKeys(baseText);
      const addedDeps = Array.from(curDeps).filter((k) => !baseDeps.has(k));
      if (addedDeps.length > 0) {
        failures.push(`禁止新增未授权依赖 (${rel}): ${addedDeps.slice(0, 6).join(", ")}`);
      }
    }
  }

  if (inv.forbid_vacuous_tests) {
    const testPaths = input.changedPaths.filter(isTestFilePath);
    for (const rel of testPaths) {
      const fullPath = path.join(input.worktreePath, rel);
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
      const content = fs.readFileSync(fullPath, "utf8");
      const vacuous = scanVacuousTestsInSource(content);
      if (vacuous.length > 0) {
        failures.push(`空壳测试未包含有效断言 (${rel}): ${vacuous.slice(0, 3).join("; ")}`);
      }
    }
  }

  return {
    invariantsOk: failures.length === 0,
    failures,
  };
}
