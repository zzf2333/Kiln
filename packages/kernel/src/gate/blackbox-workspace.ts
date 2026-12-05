import fs from "node:fs";
import path from "node:path";
import type { AcceptEntryKind } from "@kiln/protocol";
import { ensureDir } from "../store/fs-atomic.js";

const BUILD_ARTIFACT_DIRS = ["dist", "build", "lib", "out", "bin"] as const;
const PUBLIC_ASSET_DIRS = ["docs", "examples", "assets", "public"] as const;
const PUBLIC_ROOT_FILE_PREFIXES = ["README", "CHANGELOG", "LICENSE"] as const;
const BLACKBOX_DIR_NAME = "blackbox_cwd";
const EXAMPLE_CODE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const SKIP_DIR_NAMES = new Set([".git", "node_modules", "__tests__", "test", "tests"]);

function isTestFileName(name: string): boolean {
  return /\.(?:test|spec)\.[^./]+$/i.test(name);
}

export interface PrepareBlackboxWorkspaceInput {
  worktreePath: string;
  runDirPath: string;
  acceptEntryKind: AcceptEntryKind;
}

export interface PrepareBlackboxWorkspaceResult {
  cwd: string;
  isolated: boolean;
}

function isInsideRoot(candidate: string, canonicalRoot: string): boolean {
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
  return candidate === canonicalRoot || candidate.startsWith(prefix);
}

function isAllowedInternalSymlinkTarget(
  realTarget: string,
  canonicalRoot: string,
  allowedTopDirs: ReadonlySet<string>,
): boolean {
  const rel = path.relative(canonicalRoot, realTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  const segs = rel.split(path.sep);
  if (!allowedTopDirs.has(segs[0]!)) {
    return false;
  }
  return !segs.some((seg) => seg === "src" || SKIP_DIR_NAMES.has(seg));
}

function hasBuiltEntryArtifact(dirPath: string): boolean {
  if (!fs.existsSync(dirPath)) return false;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dirPath);
  } catch {
    return false;
  }
  if (!stat.isDirectory()) return false;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        if (
          entry.name.endsWith(".js") ||
          entry.name.endsWith(".mjs") ||
          entry.name.endsWith(".cjs") ||
          entry.name.endsWith(".d.ts") ||
          path.basename(dirPath) === "bin"
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function rewriteExampleSrcImports(source: string, builtRootDirName: string): string {
  return source.replace(
    /(from\s+|import\s*\(\s*|require\s*\(\s*)(["'])((?:\.\.\/)+)src(?:\/([^"']*?))?\2/g,
    (_full, prefix: string, quote: string, upPrefix: string, subPath?: string) => {
      if (!subPath || subPath.length === 0) {
        return `${prefix}${quote}${upPrefix}${builtRootDirName}/index.js${quote}`;
      }
      const rewrittenSub = subPath.replace(/\.(?:ts|tsx|mts|cts)$/, ".js");
      const finalSub = /\.(?:js|mjs|cjs|json)$/.test(rewrittenSub)
        ? rewrittenSub
        : `${rewrittenSub}.js`;
      return `${prefix}${quote}${upPrefix}${builtRootDirName}/${finalSub}${quote}`;
    },
  );
}

function removeBlackboxDirSafely(blackboxDir: string): void {
  const nmPath = path.join(blackboxDir, "node_modules");
  try {
    const lstat = fs.lstatSync(nmPath);
    if (lstat.isSymbolicLink()) {
      fs.unlinkSync(nmPath);
    }
  } catch {
    // ignore if absent
  }
  fs.rmSync(blackboxDir, { recursive: true, force: true });
}

function copyFilteredDirectory(params: {
  srcDir: string;
  destDir: string;
  canonicalRoot: string;
  allowedTopDirs: ReadonlySet<string>;
  skipSourceMaps: boolean;
  ancestorDirs: ReadonlySet<string>;
  rewriteExampleImportsFor?: string;
}): void {
  const {
    srcDir,
    destDir,
    canonicalRoot,
    allowedTopDirs,
    skipSourceMaps,
    ancestorDirs,
    rewriteExampleImportsFor,
  } = params;
  let canonicalSrc: string;
  try {
    canonicalSrc = fs.realpathSync(srcDir);
  } catch {
    return;
  }
  if (
    !isInsideRoot(canonicalSrc, canonicalRoot) ||
    !isAllowedInternalSymlinkTarget(canonicalSrc, canonicalRoot, allowedTopDirs) ||
    ancestorDirs.has(canonicalSrc)
  ) {
    return;
  }
  const nextAncestors = new Set<string>([...ancestorDirs, canonicalSrc]);
  ensureDir(destDir);
  for (const entry of fs.readdirSync(canonicalSrc, { withFileTypes: true })) {
    const srcPath = path.join(canonicalSrc, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(srcPath);
      } catch {
        continue;
      }
      if (
        !isInsideRoot(realTarget, canonicalRoot) ||
        !isAllowedInternalSymlinkTarget(realTarget, canonicalRoot, allowedTopDirs)
      ) {
        continue;
      }
      const st = fs.statSync(realTarget);
      const targetBase = path.basename(realTarget);
      if (st.isDirectory()) {
        if (
          SKIP_DIR_NAMES.has(entry.name) ||
          SKIP_DIR_NAMES.has(targetBase) ||
          entry.name === "src" ||
          targetBase === "src"
        ) {
          continue;
        }
        copyFilteredDirectory({
          srcDir: realTarget,
          destDir: destPath,
          canonicalRoot,
          allowedTopDirs,
          skipSourceMaps,
          ancestorDirs: nextAncestors,
          ...(rewriteExampleImportsFor !== undefined ? { rewriteExampleImportsFor } : {}),
        });
      } else if (
        st.isFile() &&
        !isTestFileName(entry.name) &&
        !isTestFileName(targetBase) &&
        (!skipSourceMaps || (!entry.name.endsWith(".map") && !targetBase.endsWith(".map")))
      ) {
        const ext = path.extname(entry.name);
        if (rewriteExampleImportsFor && EXAMPLE_CODE_EXTS.has(ext)) {
          const raw = fs.readFileSync(realTarget, "utf8");
          fs.writeFileSync(
            destPath,
            rewriteExampleSrcImports(raw, rewriteExampleImportsFor),
            "utf8",
          );
        } else {
          fs.copyFileSync(realTarget, destPath);
        }
      }
      continue;
    }

    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) {
        continue;
      }
      copyFilteredDirectory({
        srcDir: srcPath,
        destDir: destPath,
        canonicalRoot,
        allowedTopDirs,
        skipSourceMaps,
        ancestorDirs: nextAncestors,
        ...(rewriteExampleImportsFor !== undefined ? { rewriteExampleImportsFor } : {}),
      });
    } else if (entry.isFile()) {
      if (isTestFileName(entry.name) || (skipSourceMaps && entry.name.endsWith(".map"))) {
        continue;
      }
      const ext = path.extname(entry.name);
      if (rewriteExampleImportsFor && EXAMPLE_CODE_EXTS.has(ext)) {
        const raw = fs.readFileSync(srcPath, "utf8");
        fs.writeFileSync(destPath, rewriteExampleSrcImports(raw, rewriteExampleImportsFor), "utf8");
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
}

/**
 * Materializes a physical black-box `blackbox_cwd/` directory for `verifier` when the worktree
 * exposes built distribution artifacts alongside `package.json`. Source/test/`.git` trees are
 * omitted so acceptance stays physically black-box. Falls back to `worktreePath` otherwise.
 */
export function prepareVerifierBlackboxWorkspace(
  input: PrepareBlackboxWorkspaceInput,
): PrepareBlackboxWorkspaceResult {
  const { worktreePath, runDirPath, acceptEntryKind } = input;
  if (acceptEntryKind !== "none" || !fs.existsSync(worktreePath)) {
    return { cwd: worktreePath, isolated: false };
  }
  const pkgJsonPath = path.join(worktreePath, "package.json");
  if (!fs.existsSync(pkgJsonPath) || !fs.statSync(pkgJsonPath).isFile()) {
    return { cwd: worktreePath, isolated: false };
  }

  const presentBuildDirs = BUILD_ARTIFACT_DIRS.filter((dirName) =>
    hasBuiltEntryArtifact(path.join(worktreePath, dirName)),
  );
  if (presentBuildDirs.length === 0) {
    return { cwd: worktreePath, isolated: false };
  }

  const canonicalRoot = fs.realpathSync(worktreePath);
  const blackboxDir = path.join(runDirPath, BLACKBOX_DIR_NAME);
  removeBlackboxDirSafely(blackboxDir);
  ensureDir(blackboxDir);

  fs.copyFileSync(pkgJsonPath, path.join(blackboxDir, "package.json"));
  for (const rootEntry of fs.readdirSync(worktreePath, { withFileTypes: true })) {
    if (!rootEntry.isFile()) continue;
    const upper = rootEntry.name.toUpperCase();
    if (PUBLIC_ROOT_FILE_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      fs.copyFileSync(
        path.join(worktreePath, rootEntry.name),
        path.join(blackboxDir, rootEntry.name),
      );
    }
  }

  const allowedTopDirs = new Set<string>([...presentBuildDirs, ...PUBLIC_ASSET_DIRS]);
  const rootAncestors = new Set<string>([canonicalRoot]);
  for (const dirName of presentBuildDirs) {
    copyFilteredDirectory({
      srcDir: path.join(worktreePath, dirName),
      destDir: path.join(blackboxDir, dirName),
      canonicalRoot,
      allowedTopDirs,
      skipSourceMaps: true,
      ancestorDirs: rootAncestors,
    });
  }

  const primaryBuiltDir = presentBuildDirs[0]!;
  for (const dirName of PUBLIC_ASSET_DIRS) {
    const srcAssetDir = path.join(worktreePath, dirName);
    if (!fs.existsSync(srcAssetDir) || !fs.statSync(srcAssetDir).isDirectory()) continue;
    copyFilteredDirectory({
      srcDir: srcAssetDir,
      destDir: path.join(blackboxDir, dirName),
      canonicalRoot,
      allowedTopDirs,
      skipSourceMaps: false,
      ancestorDirs: rootAncestors,
      ...(dirName === "examples" ? { rewriteExampleImportsFor: primaryBuiltDir } : {}),
    });
  }

  const nodeModulesSrc = path.join(worktreePath, "node_modules");
  if (fs.existsSync(nodeModulesSrc)) {
    const symlinkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(nodeModulesSrc, path.join(blackboxDir, "node_modules"), symlinkType);
  }

  return { cwd: blackboxDir, isolated: true };
}

export function cleanupVerifierBlackboxWorkspace(runDirPath: string): void {
  removeBlackboxDirSafely(path.join(runDirPath, BLACKBOX_DIR_NAME));
}
