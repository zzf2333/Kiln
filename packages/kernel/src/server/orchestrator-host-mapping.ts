import fs from "node:fs";
import path from "node:path";
import {
  isHostTargetWithinScope,
  resolveCanonicalHostTarget,
  type StagedHostFileSpec,
} from "../gate/index.js";

function isAbsoluteOrHomePath(p: string): boolean {
  return path.isAbsolute(p) || p === "~" || p.startsWith("~/") || p.startsWith("~\\");
}

function stripGlobTail(pattern: string): string | null {
  const posix = pattern.replace(/\\/g, "/");
  if (!/[*?{}]/.test(posix)) {
    return posix.endsWith("/") ? posix.slice(0, -1) : posix;
  }
  const segs = posix.split("/");
  const globIdx = segs.findIndex((s) => /[*?{}]/.test(s));
  if (globIdx <= 0) {
    return null;
  }
  const prefix = segs.slice(0, globIdx).join("/");
  return prefix || "/";
}

function resolveExistingHostDir(rawPattern: string): string | null {
  if (!isAbsoluteOrHomePath(rawPattern) || /[*?{}]/.test(rawPattern)) {
    return null;
  }
  try {
    const canonical = resolveCanonicalHostTarget(rawPattern);
    if (fs.existsSync(canonical) && fs.statSync(canonical).isDirectory()) {
      return canonical;
    }
  } catch {
    // Ignore non-existent or unresolvable paths; treat as literal file pattern.
  }
  return null;
}

export function resolveStagedHostMapping(
  stagedFiles: readonly string[],
  receiptChangedPaths: readonly string[],
  contractScope: readonly string[],
): { specs: StagedHostFileSpec[]; unmappedPaths: string[] } {
  const specs: StagedHostFileSpec[] = [];
  const unmappedPaths: string[] = [];
  const absChanged = receiptChangedPaths.filter(isAbsoluteOrHomePath);
  const literalScopePaths: string[] = [];
  const scopeDirs: string[] = [];
  const seenScopeDirs = new Set<string>();

  for (const s of contractScope) {
    if (!isAbsoluteOrHomePath(s)) {
      continue;
    }
    const existingDir = resolveExistingHostDir(s);
    if (existingDir) {
      if (!seenScopeDirs.has(existingDir)) {
        seenScopeDirs.add(existingDir);
        scopeDirs.push(existingDir);
      }
      continue;
    }
    if (!/[*?{}]/.test(s) && !s.endsWith("/")) {
      literalScopePaths.push(s);
    }
    const stripped = stripGlobTail(s);
    if (stripped && !seenScopeDirs.has(stripped)) {
      seenScopeDirs.add(stripped);
      scopeDirs.push(stripped);
    }
  }

  for (let i = 0; i < stagedFiles.length; i++) {
    const stagedRel = stagedFiles[i]!;
    const stagedBase = path.posix.basename(stagedRel);

    let matchedTarget: string | undefined =
      absChanged.find(
        (p) => p.replace(/\\/g, "/").endsWith(`/${stagedRel}`) || path.basename(p) === stagedBase,
      ) ?? (absChanged.length === stagedFiles.length ? absChanged[i] : undefined);

    if (!matchedTarget) {
      matchedTarget =
        literalScopePaths.find(
          (p) => p.replace(/\\/g, "/").endsWith(`/${stagedRel}`) || path.basename(p) === stagedBase,
        ) ??
        (literalScopePaths.length === 1 &&
        stagedFiles.length === 1 &&
        !stagedRel.includes("/") &&
        (fs.existsSync(literalScopePaths[0]!) ||
          path.posix.extname(literalScopePaths[0]!.replace(/\\/g, "/")) !== "" ||
          path.posix.extname(stagedRel) === "")
          ? literalScopePaths[0]
          : undefined);
    }

    if (!matchedTarget && process.platform !== "win32" && !stagedRel.startsWith("/")) {
      const rootedCandidate = `/${stagedRel}`;
      try {
        const canonicalRooted = resolveCanonicalHostTarget(rootedCandidate);
        if (isHostTargetWithinScope(canonicalRooted, contractScope)) {
          matchedTarget = rootedCandidate;
        }
      } catch {
        // Ignore unresolvable or out-of-scope rooted candidate; fall back to scopeDirs.
      }
    }

    if (!matchedTarget && scopeDirs.length > 0) {
      const candidateDir = scopeDirs[0]!;
      try {
        if (fs.existsSync(candidateDir) && fs.statSync(candidateDir).isDirectory()) {
          matchedTarget = path.join(candidateDir, stagedRel);
        } else if (!fs.existsSync(candidateDir)) {
          try {
            fs.lstatSync(candidateDir);
          } catch (lstatErr) {
            if ((lstatErr as NodeJS.ErrnoException)?.code === "ENOENT") {
              matchedTarget = path.join(candidateDir, stagedRel);
            }
          }
        }
      } catch {
        matchedTarget = path.join(candidateDir, stagedRel);
      }
    }

    if (matchedTarget) {
      specs.push({ stagedRelativePath: stagedRel, targetPath: matchedTarget });
    } else {
      unmappedPaths.push(stagedRel);
    }
  }

  return { specs, unmappedPaths };
}
