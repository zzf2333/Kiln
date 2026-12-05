import {
  isGateReportPassed,
  type GateReport,
  type ReviewerReceiptFrontmatter,
  type VerifierReceiptFrontmatter,
} from "@kiln/protocol";

/**
 * Computes a deterministic failure fingerprint from `GATE.yaml` to detect stuck rework loops.
 * Returns `null` when all gate checks passed.
 */
export function computeGateFailureFingerprint(report: GateReport): string | null {
  if (isGateReportPassed(report)) {
    return null;
  }

  const parts: string[] = [];
  if (!report.schema_ok) {
    parts.push("gate:schema");
  }
  if (!report.scope_ok) {
    parts.push(`gate:scope:${[...report.out_of_scope_paths].sort().join(",")}`);
  }
  if (report.artifacts_ok === false) {
    parts.push("gate:artifacts");
  }
  if (report.accept_exit_code !== 0) {
    parts.push(`gate:accept:exit=${report.accept_exit_code}`);
  }
  if (report.probes_ok === false) {
    const failedProbes = (report.probe_results ?? [])
      .filter((p) => p.exit_code !== 0 || p.timed_out)
      .map((p) => p.name)
      .sort();
    parts.push(`gate:probes:${failedProbes.join(",")}`);
  }
  if (report.invariants_ok === false) {
    const invSummary = (report.invariant_failures ?? [])
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .sort();
    parts.push(`gate:invariants:${invSummary.join(",") || "failed"}`);
  }
  return parts.join("|");
}

function extractDefectListBody(markdownBody: string): string {
  const headingMatch = /^#{1,3}[ \t]+缺陷清单(?:[ \t:(（][^\r\n]*)?(?=\r?\n|$)/m.exec(markdownBody);
  if (!headingMatch) {
    return "";
  }
  const after = markdownBody.slice(headingMatch.index + headingMatch[0].length);
  const nextHeading = /^#{1,3}[ \t]+/m.exec(after);
  return (nextHeading ? after.slice(0, nextHeading.index) : after).trim();
}

/**
 * Computes a deterministic failure fingerprint from a reviewer receipt's blocking P0/P1 findings.
 * Returns `null` when review passed with zero P0/P1 findings.
 */
export function computeReviewerFailureFingerprint(
  frontmatter: ReviewerReceiptFrontmatter,
  body?: string,
): string | null {
  const hasBlocking = frontmatter.p0 > 0 || frontmatter.p1 > 0;
  if (frontmatter.verdict === "pass" && !hasBlocking) {
    return null;
  }

  const signatures: string[] = [];
  if (Array.isArray(frontmatter.findings)) {
    for (const f of frontmatter.findings) {
      if (f.severity !== "P0" && f.severity !== "P1") continue;
      const token = (f.location?.trim() || f.title.trim()).toLowerCase().slice(0, 64);
      if (token.length > 0) {
        signatures.push(`${f.severity}:${token}`);
      }
    }
  }

  if (signatures.length === 0 && body) {
    const defectSection = extractDefectListBody(body);
    const findingLineRe =
      /^(?:(?:[-*•]|\d+[.)、])\s*)?(?:\*\*)?(?:\[(P[01])\]|(P[01])(?:\*\*)?\s*[—–\-·:：])\s*(.+)$/i;
    for (const rawLine of defectSection.split(/\r?\n/)) {
      const line = rawLine.trim();
      const levelMatch = findingLineRe.exec(line);
      if (!levelMatch) {
        continue;
      }
      const level = (levelMatch[1] ?? levelMatch[2] ?? "").toUpperCase();
      const rest = levelMatch[3]!.trim();
      const backtickMatch = /`([^`]+)`/.exec(rest);
      const clause = (backtickMatch?.[1] ?? rest.split(/\s*[—–\-·。:：]\s*/)[0] ?? rest)
        .replace(/^\*\*|\*\*$/g, "")
        .trim()
        .toLowerCase()
        .slice(0, 64);
      if (level && clause.length > 0) {
        signatures.push(`${level}:${clause}`);
      }
    }
  }

  const uniqueSorted = Array.from(new Set(signatures)).sort().slice(0, 5);
  if (uniqueSorted.length > 0) {
    return `review:${uniqueSorted.join("|")}`;
  }

  return `review:p0=${frontmatter.p0}:p1=${frontmatter.p1}`;
}

/**
 * Computes a deterministic failure fingerprint from a verifier receipt's failed scenarios
 * or summary body to detect stuck accept rework loops. Returns `null` when passed.
 */
export function computeVerifierFailureFingerprint(
  frontmatter: VerifierReceiptFrontmatter,
  body?: string,
): string | null {
  if (frontmatter.verdict === "pass" && frontmatter.failed_scenarios === 0) {
    return null;
  }

  const signatures: string[] = [];
  if (Array.isArray(frontmatter.scenarios)) {
    for (const s of frontmatter.scenarios) {
      if (s.status !== "fail") continue;
      const token = s.name.trim().toLowerCase().slice(0, 64);
      if (token.length > 0) {
        signatures.push(token);
      }
    }
  }

  const uniqueSorted = Array.from(new Set(signatures)).sort().slice(0, 5);
  if (uniqueSorted.length > 0) {
    return `accept:${uniqueSorted.join("|")}`;
  }

  if (body) {
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) {
        continue;
      }
      const normalized = line
        .replace(/^[-*•]\s*/, "")
        .toLowerCase()
        .slice(0, 64);
      if (normalized.length > 0) {
        return `accept:body:${normalized}`;
      }
    }
  }

  return `accept:failed=${frontmatter.failed_scenarios}:console=${frontmatter.console_errors_count ?? 0}`;
}
