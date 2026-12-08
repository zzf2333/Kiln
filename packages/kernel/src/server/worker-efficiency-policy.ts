export const DEFAULT_BASH_OUTPUT_MAX_CHARS = 8_000;
export const ESCALATE_FAILED_IMPLEMENT_ROUNDS_THRESHOLD = 1;
export const ESCALATE_ESTIMATED_CHANGED_FILES_THRESHOLD = 15;
export const ESCALATE_BASH_LOOP_MIN_TURNS = 80;
export const ESCALATE_BASH_LOOP_MIN_RATIO = 0.85;

const DEFAULT_HEAD_SHARE = 0.4;

export interface TruncateBashToolOutputOptions {
  maxChars?: number;
  headChars?: number;
  tailChars?: number;
}

export interface TruncateBashToolOutputResult {
  text: string;
  truncated: boolean;
  omittedChars: number;
}

export interface ImplementTierEscalationInput {
  currentRoleId?: string;
  escalationTarget?: string;
  failedImplementRounds: number;
  lastRunTurns?: number;
  lastRunBashRatio?: number;
  estimatedChangedFiles?: number;
}

export interface ImplementTierEscalationDecision {
  escalate: boolean;
  targetRoleId?: string;
  reason?: string;
}

function normalizeNonNegativeInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.floor(value));
}

function formatOmissionMarker(omittedChars: number): string {
  return `\n... [output truncated: omitted ${omittedChars} chars; showing head + tail] ...\n`;
}

/**
 * Smart head+tail truncation for noisy bash tool outputs so full-file dumps cannot
 * silently bloat a 200K context window while preserving both initial error headers
 * and final test summaries / stack frames. Idempotent on already-bounded outputs.
 */
export function truncateBashToolOutput(
  raw: string,
  opts: TruncateBashToolOutputOptions = {},
): TruncateBashToolOutputResult {
  const maxChars = normalizeNonNegativeInt(opts.maxChars) ?? DEFAULT_BASH_OUTPUT_MAX_CHARS;
  if (raw.length <= maxChars) {
    return {
      text: raw,
      truncated: false,
      omittedChars: 0,
    };
  }

  const maxMarkerLen = formatOmissionMarker(raw.length).length;
  if (maxChars <= maxMarkerLen) {
    return {
      text: raw.slice(0, maxChars),
      truncated: true,
      omittedChars: raw.length - maxChars,
    };
  }

  const available = maxChars - maxMarkerLen;
  const requestedHead = normalizeNonNegativeInt(opts.headChars);
  const requestedTail = normalizeNonNegativeInt(opts.tailChars);

  let headBudget: number;
  let tailBudget: number;

  if (requestedHead !== undefined && requestedTail !== undefined) {
    const sum = requestedHead + requestedTail;
    if (sum <= available) {
      headBudget = requestedHead;
      tailBudget = requestedTail;
    } else if (sum === 0) {
      headBudget = 0;
      tailBudget = 0;
    } else {
      headBudget = Math.floor((requestedHead / sum) * available);
      tailBudget = available - headBudget;
    }
  } else if (requestedHead !== undefined) {
    headBudget = Math.min(requestedHead, available);
    tailBudget = available - headBudget;
  } else if (requestedTail !== undefined) {
    tailBudget = Math.min(requestedTail, available);
    headBudget = available - tailBudget;
  } else {
    headBudget = Math.floor(available * DEFAULT_HEAD_SHARE);
    tailBudget = available - headBudget;
  }

  const head = headBudget > 0 ? raw.slice(0, headBudget) : "";
  const tail = tailBudget > 0 ? raw.slice(raw.length - tailBudget) : "";
  const omittedChars = raw.length - (head.length + tail.length);
  const marker = formatOmissionMarker(omittedChars);

  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
    omittedChars,
  };
}

/**
 * Evaluates whether an `implement` worker should automatically escalate tiers
 * (e.g. `fast_fix` -> `main_dev`) based on prior round failure, blast radius,
 * or sustained high-turn bash-heavy churn.
 */
export function evaluateImplementTierEscalation(
  input: ImplementTierEscalationInput,
): ImplementTierEscalationDecision {
  const targetRoleId = input.escalationTarget?.trim();
  const currentRoleId = input.currentRoleId?.trim();
  if (!targetRoleId || (currentRoleId !== undefined && currentRoleId === targetRoleId)) {
    return { escalate: false };
  }

  if (
    Number.isFinite(input.failedImplementRounds) &&
    input.failedImplementRounds >= ESCALATE_FAILED_IMPLEMENT_ROUNDS_THRESHOLD
  ) {
    return {
      escalate: true,
      targetRoleId,
      reason: `failed_implement_rounds (${input.failedImplementRounds} >= ${ESCALATE_FAILED_IMPLEMENT_ROUNDS_THRESHOLD})`,
    };
  }

  if (
    input.estimatedChangedFiles !== undefined &&
    Number.isFinite(input.estimatedChangedFiles) &&
    input.estimatedChangedFiles > ESCALATE_ESTIMATED_CHANGED_FILES_THRESHOLD
  ) {
    return {
      escalate: true,
      targetRoleId,
      reason: `estimated_changed_files (${input.estimatedChangedFiles} > ${ESCALATE_ESTIMATED_CHANGED_FILES_THRESHOLD})`,
    };
  }

  const bashRatio = input.lastRunBashRatio ?? 0;
  if (
    input.lastRunTurns !== undefined &&
    Number.isFinite(input.lastRunTurns) &&
    Number.isFinite(bashRatio) &&
    input.lastRunTurns >= ESCALATE_BASH_LOOP_MIN_TURNS &&
    bashRatio >= ESCALATE_BASH_LOOP_MIN_RATIO
  ) {
    return {
      escalate: true,
      targetRoleId,
      reason: `high_bash_turn_churn (turns=${input.lastRunTurns} >= ${ESCALATE_BASH_LOOP_MIN_TURNS}, bash_ratio=${bashRatio.toFixed(2)} >= ${ESCALATE_BASH_LOOP_MIN_RATIO})`,
    };
  }

  return { escalate: false };
}
