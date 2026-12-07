export interface ReceiptFinding {
  severity: "P0" | "P1" | "P2";
  title: string;
  location: string;
  detail: string;
}

export interface ReceiptScenario {
  name: string;
  status: "pass" | "fail" | "skipped";
  note: string;
}

export interface ParsedReceiptDocument {
  verdict?: string;
  outcome?: string;
  decisionKind?: string;
  chosenApproach?: string;
  inputRef?: string;
  outputRef?: string;
  reviewedRef?: string;
  entryMode?: string;
  p0: number;
  p1: number;
  p2: number;
  passedScenarios: number;
  failedScenarios: number;
  requiresHumanApproval: boolean;
  requiresScopeExpansion: boolean;
  requiresContractChange: boolean;
  changedPaths: string[];
  findings: ReceiptFinding[];
  scenarios: ReceiptScenario[];
  body: string;
}

function unquoteYaml(raw: string): string {
  const s = raw.trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1).replace(/\\n/g, " ").replace(/\\"/g, '"');
  }
  return s;
}

function parseBool(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === "true";
}

function parseNum(raw: string | undefined): number {
  const n = Number(raw?.trim());
  return Number.isFinite(n) ? n : 0;
}

function normalizeSeverity(raw: string | undefined): "P0" | "P1" | "P2" {
  const up = (raw ?? "P1").trim().toUpperCase();
  if (up === "P0" || up === "P1" || up === "P2") return up;
  return "P1";
}

function normalizeScenarioStatus(raw: string | undefined): "pass" | "fail" | "skipped" {
  const low = (raw ?? "pass").trim().toLowerCase();
  if (low === "fail" || low === "skipped" || low === "pass") return low;
  return "pass";
}

export function cleanMdExcerpt(raw: string | null | undefined, maxLen = 320): string {
  if (!raw) return "";
  const lines = String(raw)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 && !line.startsWith("|") && !/\|---/.test(line) && !/^---+$/.test(line),
    )
    .map((line) => line.replace(/^#{1,6}\s+/, ""));
  let text = lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text.length > maxLen) {
    text = text.slice(0, maxLen).replace(/[\s,.;:!?，。；：、`\-\x2a]+$/, "");
  }
  const tickCount = (text.match(/`/g) ?? []).length;
  if (tickCount % 2 === 1) {
    const lastIdx = text.lastIndexOf("`");
    if (lastIdx >= 0) text = text.slice(0, lastIdx) + text.slice(lastIdx + 1);
  }
  const boldCount = (text.match(/\*\*/g) ?? []).length;
  if (boldCount % 2 === 1) {
    const lastIdx = text.lastIndexOf("**");
    if (lastIdx >= 0) text = text.slice(0, lastIdx) + text.slice(lastIdx + 2);
  }
  return text.trim();
}

export function extractMarkdownSection(
  body: string | null | undefined,
  patterns: readonly RegExp[],
  maxLen = 440,
): string {
  if (!body) return "";
  for (const re of patterns) {
    const match = body.match(re);
    if (match?.[1]) {
      const cleaned = cleanMdExcerpt(match[1], maxLen);
      if (cleaned) return cleaned;
    }
  }
  return "";
}

export function summarizeGatePassLine(
  output: string | undefined,
  cmd: string | undefined,
  exitCode: number,
  durMs: number,
): string {
  const lines = String(output ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const testLine =
    [...lines].reverse().find((line) => /\bTests\s+\d+\s+passed/i.test(line)) ??
    [...lines].reverse().find((line) => /\b\d+\s+passed\b/i.test(line));
  if (testLine) return testLine;
  if (exitCode === 0) {
    return `${cmd || "gate"} -> exit 0 (${durMs}ms)`;
  }
  return `exit ${exitCode}${lines.length > 0 ? ` · ${lines[lines.length - 1]}` : ""}`;
}

export function parseReceiptDocument(raw: string | null | undefined): ParsedReceiptDocument {
  const empty: ParsedReceiptDocument = {
    p0: 0,
    p1: 0,
    p2: 0,
    passedScenarios: 0,
    failedScenarios: 0,
    requiresHumanApproval: false,
    requiresScopeExpansion: false,
    requiresContractChange: false,
    changedPaths: [],
    findings: [],
    scenarios: [],
    body: raw?.trim() ?? "",
  };
  if (!raw) return empty;

  const match = raw.trim().match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/);
  if (!match) return empty;

  const yamlLines = (match[1] ?? "").split(/\r?\n/);
  empty.body = (match[2] ?? "").trim();

  const scalars: Record<string, string> = {};
  let section: "changed_paths" | "findings" | "scenarios" | null = null;
  let sectionItemIndent: number | null = null;
  let currentFinding: Partial<ReceiptFinding> | null = null;
  let currentScenario: Partial<ReceiptScenario> | null = null;
  let multilineKey: string | null = null;
  let multilineTarget: "scalar" | "finding" | "scenario" | null = null;
  let multilineIndent = -1;
  let multilineBuf: string[] = [];

  const indentOf = (s: string): number => s.match(/^\s*/)?.[0].length ?? 0;

  const flushMultiline = () => {
    if (!multilineKey || !multilineTarget) return;
    const joined = multilineBuf.join(" ").replace(/\s+/g, " ").trim();
    if (multilineTarget === "scalar") scalars[multilineKey] = joined;
    else if (multilineTarget === "finding" && currentFinding) {
      currentFinding[multilineKey as keyof ReceiptFinding] = joined as never;
    } else if (multilineTarget === "scenario" && currentScenario) {
      currentScenario[multilineKey as keyof ReceiptScenario] = joined as never;
    }
    multilineKey = null;
    multilineTarget = null;
    multilineIndent = -1;
    multilineBuf = [];
  };

  const flushFinding = () => {
    if (!currentFinding) return;
    const title = (currentFinding.title ?? "").trim();
    const location = (currentFinding.location ?? "").trim();
    const detail = (currentFinding.detail ?? "").trim();
    if (title || location || detail) {
      empty.findings.push({
        severity: normalizeSeverity(currentFinding.severity),
        title,
        location,
        detail,
      });
    }
    currentFinding = null;
  };

  const flushScenario = () => {
    if (!currentScenario) return;
    const name = (currentScenario.name ?? "").trim();
    const note = (currentScenario.note ?? "").trim();
    if (name || note) {
      empty.scenarios.push({
        name,
        status: normalizeScenarioStatus(currentScenario.status),
        note,
      });
    }
    currentScenario = null;
  };

  for (const line of yamlLines) {
    if (multilineKey) {
      if (line.trim() === "") {
        multilineBuf.push("");
        continue;
      }
      if (indentOf(line) > multilineIndent) {
        multilineBuf.push(line.trim());
        continue;
      }
      flushMultiline();
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (!line.startsWith(" ") && !line.startsWith("\t")) {
      flushFinding();
      flushScenario();
      section = null;
      sectionItemIndent = null;
      const idx = trimmed.indexOf(":");
      if (idx <= 0) continue;
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed.slice(idx + 1).trim();
      if (key === "changed_paths" || key === "findings" || key === "scenarios") {
        section = key;
        if (key === "changed_paths" && val.startsWith("[") && val.endsWith("]")) {
          const items = val
            .slice(1, -1)
            .split(",")
            .map((s) => unquoteYaml(s))
            .filter(Boolean);
          empty.changedPaths.push(...items);
        }
        continue;
      }
      if (val === ">" || val === "|") {
        multilineKey = key;
        multilineTarget = "scalar";
        multilineIndent = 0;
        multilineBuf = [];
      } else {
        scalars[key] = unquoteYaml(val);
      }
      continue;
    }

    if (section === "changed_paths" && trimmed.startsWith("- ")) {
      const val = unquoteYaml(trimmed.slice(2));
      if (val) empty.changedPaths.push(val);
      continue;
    }

    if (section === "findings" || section === "scenarios") {
      const lineIndent = indentOf(line);
      const bulletMatch = line.match(/^(\s*)-\s+(.*)$/);
      let clean = trimmed;
      if (bulletMatch) {
        const bIndent = bulletMatch[1]!.length;
        if (sectionItemIndent === null) sectionItemIndent = bIndent;
        if (bIndent <= sectionItemIndent) {
          clean = bulletMatch[2]!.trim();
          if (section === "findings") {
            flushFinding();
            currentFinding = {};
          } else {
            flushScenario();
            currentScenario = {};
          }
        } else {
          // 忽略对象内部更深层嵌套列表（如 scenario.evidence_files）
          continue;
        }
      } else if (sectionItemIndent !== null && lineIndent <= sectionItemIndent) {
        // 遇到缩进不大于父列表项缩进的非列表行时跳过嵌套块以外的内容
        continue;
      }

      const idx = clean.indexOf(":");
      if (idx <= 0) continue;
      const k = clean.slice(0, idx).trim();
      const v = clean.slice(idx + 1).trim();
      const allowedKey =
        section === "findings"
          ? k === "severity" || k === "title" || k === "location" || k === "detail"
          : k === "name" || k === "status" || k === "note";
      if (!allowedKey) continue;
      if (v === ">" || v === "|") {
        multilineKey = k;
        multilineTarget = section === "findings" ? "finding" : "scenario";
        multilineIndent = bulletMatch ? sectionItemIndent! : lineIndent;
        multilineBuf = [];
      } else if (section === "findings" && currentFinding) {
        currentFinding[k as keyof ReceiptFinding] = unquoteYaml(v) as never;
      } else if (section === "scenarios" && currentScenario) {
        currentScenario[k as keyof ReceiptScenario] = unquoteYaml(v) as never;
      }
    }
  }

  flushMultiline();
  flushFinding();
  flushScenario();

  empty.verdict = scalars.verdict;
  empty.outcome = scalars.outcome;
  empty.decisionKind = scalars.decision_kind;
  empty.chosenApproach = scalars.chosen_approach;
  empty.inputRef = scalars.input_ref;
  empty.outputRef = scalars.output_ref;
  empty.reviewedRef = scalars.reviewed_ref;
  empty.entryMode = scalars.entry_mode;
  empty.p0 = parseNum(scalars.p0);
  empty.p1 = parseNum(scalars.p1);
  empty.p2 = parseNum(scalars.p2);
  empty.passedScenarios = parseNum(scalars.passed_scenarios);
  empty.failedScenarios = parseNum(scalars.failed_scenarios);
  empty.requiresHumanApproval = parseBool(scalars.requires_human_approval);
  empty.requiresScopeExpansion = parseBool(scalars.requires_scope_expansion);
  empty.requiresContractChange = parseBool(scalars.requires_contract_change);

  return empty;
}
