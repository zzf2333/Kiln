import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CODEX_SHARED_FILES = [
  "auth.json",
  "config.toml",
  "instructions.md",
  "AGENTS.md",
  "hooks.json",
] as const;

const CODEX_SHARED_DIRS = ["skills", "agents", "rules", "plugins", "vendor_imports"] as const;

/**
 * Resolves Kiln's isolated `CODEX_HOME` directory under `<kilnHome>/agent-homes/codex`
 * so Kiln background runs never pollute the user's personal `~/.codex` session list.
 */
export function resolveIsolatedCodexHome(kilnHome: string): string {
  return path.join(path.resolve(kilnHome), "agent-homes", "codex");
}

function isPathWithinDir(candidatePath: string, parentDir: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedParent = path.resolve(parentDir);
  if (resolvedCandidate === resolvedParent) {
    return true;
  }
  const prefix = resolvedParent.endsWith(path.sep) ? resolvedParent : resolvedParent + path.sep;
  return resolvedCandidate.startsWith(prefix);
}

function removeStaleMirrorSymlink(dstPath: string, targetDir: string, sourceDir: string): void {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(dstPath);
  } catch {
    return;
  }
  if (!lst.isSymbolicLink()) {
    return;
  }
  try {
    const rawLink = fs.readlinkSync(dstPath);
    const resolvedLink = path.resolve(targetDir, rawLink);
    if (isPathWithinDir(resolvedLink, sourceDir)) {
      fs.rmSync(dstPath, { force: true });
    }
  } catch {
    fs.rmSync(dstPath, { force: true });
  }
}

/**
 * Prepares an isolated `CODEX_HOME` under `<kilnHome>/agent-homes/codex` by mirroring
 * shared auth/config/extensions from `sourceCodexHome` (defaulting to `$CODEX_HOME` or `~/.codex`)
 * while excluding all conversation history, session indexes, and SQLite state files.
 */
export function prepareIsolatedCodexHome(
  kilnHome: string,
  options?: {
    sourceCodexHome?: string;
    platform?: NodeJS.Platform;
  },
): string {
  const platform = options?.platform ?? process.platform;
  const targetDir = resolveIsolatedCodexHome(kilnHome);
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    try {
      fs.chmodSync(targetDir, 0o700);
    } catch {
      // Ignore chmod failure on unsupported filesystems.
    }
  }

  const explicitSource = options?.sourceCodexHome?.trim();
  const envSource = process.env.CODEX_HOME?.trim();
  const rawSource =
    explicitSource && explicitSource.length > 0
      ? explicitSource
      : envSource && envSource.length > 0 && path.resolve(envSource) !== targetDir
        ? envSource
        : path.join(os.homedir(), ".codex");
  const sourceDir = path.resolve(rawSource);

  if (sourceDir === targetDir || !fs.existsSync(sourceDir)) {
    return targetDir;
  }

  for (const name of CODEX_SHARED_FILES) {
    const srcPath = path.join(sourceDir, name);
    const dstPath = path.join(targetDir, name);
    let srcStat: fs.Stats | null = null;
    try {
      const st = fs.statSync(srcPath);
      if (st.isFile()) {
        srcStat = st;
      }
    } catch {
      srcStat = null;
    }

    if (!srcStat) {
      removeStaleMirrorSymlink(dstPath, targetDir, sourceDir);
      continue;
    }

    let dstLstat: fs.Stats | null = null;
    try {
      dstLstat = fs.lstatSync(dstPath);
    } catch {
      dstLstat = null;
    }

    if (dstLstat) {
      if (dstLstat.isSymbolicLink()) {
        try {
          const resolvedLink = path.resolve(targetDir, fs.readlinkSync(dstPath));
          if (resolvedLink === srcPath) {
            continue;
          }
          if (isPathWithinDir(resolvedLink, sourceDir)) {
            fs.rmSync(dstPath, { force: true });
          } else {
            continue;
          }
        } catch {
          fs.rmSync(dstPath, { force: true });
        }
      } else if (dstLstat.isFile()) {
        if (name === "auth.json" && dstLstat.mtimeMs >= srcStat.mtimeMs) {
          continue;
        }
        if (dstLstat.mtimeMs >= srcStat.mtimeMs) {
          continue;
        }
      } else {
        continue;
      }
    }

    try {
      fs.symlinkSync(srcPath, dstPath, "file");
    } catch {
      try {
        fs.copyFileSync(srcPath, dstPath);
        if (platform !== "win32" && name === "auth.json") {
          try {
            fs.chmodSync(dstPath, 0o600);
          } catch {
            // Ignore chmod failure.
          }
        }
      } catch {
        // Non-fatal mirror failure; Codex can still boot with defaults.
      }
    }
  }

  for (const dirName of CODEX_SHARED_DIRS) {
    const srcPath = path.join(sourceDir, dirName);
    const dstPath = path.join(targetDir, dirName);
    let srcIsDir = false;
    try {
      srcIsDir = fs.statSync(srcPath).isDirectory();
    } catch {
      srcIsDir = false;
    }

    if (!srcIsDir) {
      removeStaleMirrorSymlink(dstPath, targetDir, sourceDir);
      continue;
    }

    let dstLstat: fs.Stats | null = null;
    try {
      dstLstat = fs.lstatSync(dstPath);
    } catch {
      dstLstat = null;
    }

    if (dstLstat) {
      if (dstLstat.isSymbolicLink()) {
        try {
          const resolvedLink = path.resolve(targetDir, fs.readlinkSync(dstPath));
          if (resolvedLink === srcPath) {
            continue;
          }
          if (isPathWithinDir(resolvedLink, sourceDir)) {
            fs.rmSync(dstPath, { force: true });
          } else {
            continue;
          }
        } catch {
          fs.rmSync(dstPath, { force: true });
        }
      } else {
        continue;
      }
    }

    try {
      fs.symlinkSync(srcPath, dstPath, platform === "win32" ? "junction" : "dir");
    } catch {
      // Ignore unsupported directory symlink permissions gracefully.
    }
  }

  return targetDir;
}
