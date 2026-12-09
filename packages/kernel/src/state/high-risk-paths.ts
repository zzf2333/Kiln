const HIGH_RISK_REVIEW_PATH_PREFIXES = [
  "packages/kernel/src/state/",
  "packages/kernel/src/store/",
  "packages/kernel/src/gate/",
  "packages/kernel/src/backend/",
  "packages/kernel/src/server/",
  "packages/mcp/",
  "packages/cli/",
  "apps/desktop/",
  "scripts/install.",
  "scripts/build-binary.mjs",
  ".github/workflows/release.yml",
] as const;

/**
 * Returns true if any modified relative path touches a `high` risk path defined in `REVIEW.md` §2.
 */
export function touchesHighRiskReviewPaths(changedPaths: readonly string[]): boolean {
  for (const rawPath of changedPaths) {
    const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (!normalized) {
      continue;
    }
    if (
      HIGH_RISK_REVIEW_PATH_PREFIXES.some((prefix) =>
        prefix.endsWith("/") || prefix.endsWith(".")
          ? normalized.startsWith(prefix)
          : normalized === prefix,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Fail-closed check for static `contract.scope` globs or parent directories that could match
 * any `REVIEW.md` §2 high-risk path prefix (including `**`, `*`, or ancestor directories).
 */
export function scopeMayTouchHighRiskReviewPaths(scopePatterns: readonly string[]): boolean {
  if (scopePatterns.length === 0) {
    return true;
  }
  for (const rawPattern of scopePatterns) {
    const normalized = rawPattern.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (
      !normalized ||
      normalized === "." ||
      normalized === ".." ||
      /(^|\/)\.\.($|\/)/.test(normalized)
    ) {
      return true;
    }
    if (touchesHighRiskReviewPaths([normalized])) {
      return true;
    }
    const stripped = normalized.replace(/\/+$/, "");
    if (
      !stripped ||
      HIGH_RISK_REVIEW_PATH_PREFIXES.some((prefix) => prefix.startsWith(`${stripped}/`))
    ) {
      return true;
    }
    const globIdx = normalized.search(/[*?[\]{}]/);
    if (globIdx !== -1) {
      const lit = normalized.slice(0, globIdx);
      const litNoSlash = lit.replace(/\/+$/, "");
      if (!litNoSlash) {
        return true;
      }
      if (
        touchesHighRiskReviewPaths([lit]) ||
        HIGH_RISK_REVIEW_PATH_PREFIXES.some((p) => p.startsWith(lit))
      ) {
        return true;
      }
    }
  }
  return false;
}
