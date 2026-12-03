import fs from "node:fs";
import { parseArgs } from "node:util";
import { DEFAULT_KILND_PORT, assertSafeSegment } from "@kiln/kernel";
import {
  AUTONOMY_MODES,
  EXPRESS_PRESETS,
  PRIORITIES,
  WORKSPACE_MODES,
  type PendingDecision,
} from "@kiln/protocol";

export { checkDoctorProviders } from "./cli-doctor.js";

const DEFAULT_WATCH_POLL_MS = 500;
const DEFAULT_WATCH_TIMEOUT_SEC = 1800;
const API_TIMEOUT_MS = 5_000;

export interface DispatchIo {
  out(line: string): void;
  err(line: string): void;
  getStdout(): string;
  getStderr(): string;
}

export interface DispatchRuntimeOptions {
  kilnHome?: string;
  host?: string;
  port?: number;
  fetchImpl?: typeof fetch;
  stdin?: string;
  isDaemonRunning?: () => Promise<boolean> | boolean;
}

export interface DispatchResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  data?: unknown;
}

export interface DispatchCheckResult {
  id: "node" | "git" | "apfs_clone" | "kilnd" | "providers" | "service";
  ok: boolean;
  required: boolean;
  status: "pass" | "warn" | "fail" | "skip";
  detail: string;
  meta?: Record<string, unknown>;
}

export interface CliDispatchDeps {
  usageError(message: string, helpText?: string): Error;
  applyCliKilnHomeOverride(
    options: DispatchRuntimeOptions,
    kilnHomeFlag: string | undefined,
    helpText?: string,
  ): DispatchRuntimeOptions;
  resolveCliKilnHome(options: DispatchRuntimeOptions): string;
  parseHostValue(rawHost: string | undefined, fallback?: string): string;
  parsePortValue(rawPort: string | undefined, fallback: number, allowZero: boolean): number;
  buildBaseUrl(host: string, port: number): string;
  resolveTargetDaemonRunning(
    options: DispatchRuntimeOptions,
    kilnHome: string,
    baseUrl: string,
    fetchImpl: typeof fetch,
  ): Promise<{ explicitRunning: boolean | null; foreignInstanceId?: string }>;
  fetchWithTimeout(
    fetchImpl: typeof fetch,
    url: string,
    init: RequestInit | undefined,
    timeoutMs: number,
  ): Promise<Response>;
  readErrorMessage(res: Response): Promise<string>;
  formatPendingDecisionBlock(dec: PendingDecision): string[];
}

export const DISPATCH_COMMAND_HELP = {
  run: 'Usage: kiln run "<prompt>" [--id <id>] [--space <id>] [--preset quick|standard_dev|full_delivery] [--autonomy copilot|cruise|overnight] [--priority P0|P1|P2|P3] [--workspace-mode <mode>] [--scope <csv>] [--accept-cmd <cmd>] [--port <port>] [--host <host>] [--kiln-home <dir>] [--json]',
  dispatch:
    "Usage: kiln dispatch [--file <path>] [--space <id>] [--preset quick|standard_dev|full_delivery] [--autonomy copilot|cruise|overnight] [--port <port>] [--host <host>] [--kiln-home <dir>] [--json]",
  watch:
    "Usage: kiln watch <task-id...> [--timeout-sec <sec>] [--poll-ms <ms>] [--port <port>] [--host <host>] [--kiln-home <dir>] [--json]",
} as const;

function validateEnumFlag<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  flagName: string,
  helpText: string,
  deps: CliDispatchDeps,
): T | undefined {
  if (raw === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(raw)) {
    throw deps.usageError(
      `Invalid --${flagName} "${raw}": expected one of ${allowed.join(", ")}`,
      helpText,
    );
  }
  return raw as T;
}

async function resolveOnlineConnection(
  options: DispatchRuntimeOptions,
  kilnHomeFlag: string | undefined,
  portFlag: string | undefined,
  hostFlag: string | undefined,
  helpText: string,
  deps: CliDispatchDeps,
): Promise<{ kilnHome: string; baseUrl: string; fetchImpl: typeof fetch }> {
  const overridden = deps.applyCliKilnHomeOverride(options, kilnHomeFlag, helpText);
  const kilnHome = deps.resolveCliKilnHome(overridden);
  const host = deps.parseHostValue(hostFlag, overridden.host);
  const port = deps.parsePortValue(portFlag, overridden.port ?? DEFAULT_KILND_PORT, false);
  const baseUrl = deps.buildBaseUrl(host, port);
  const fetchImpl = overridden.fetchImpl ?? globalThis.fetch;

  const targetDaemon = await deps.resolveTargetDaemonRunning(
    overridden,
    kilnHome,
    baseUrl,
    fetchImpl,
  );
  if (targetDaemon.foreignInstanceId) {
    throw new Error(
      `kilnd at ${baseUrl} belongs to another KILN_HOME instance (${targetDaemon.foreignInstanceId}); pass --port <port>.`,
    );
  }
  return { kilnHome, baseUrl, fetchImpl };
}

export async function handleRun(
  args: readonly string[],
  options: DispatchRuntimeOptions,
  io: DispatchIo,
  deps: CliDispatchDeps,
): Promise<DispatchResult> {
  const parsed = parseArgs({
    args: [...args],
    options: {
      id: { type: "string" },
      space: { type: "string" },
      preset: { type: "string" },
      autonomy: { type: "string" },
      priority: { type: "string" },
      "workspace-mode": { type: "string" },
      scope: { type: "string" },
      "accept-cmd": { type: "string" },
      port: { type: "string", short: "p" },
      host: { type: "string" },
      "kiln-home": { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: true,
  });

  if (parsed.values.help) {
    io.out(DISPATCH_COMMAND_HELP.run);
    return { exitCode: 0, stdout: io.getStdout(), stderr: io.getStderr() };
  }

  const prompt = parsed.positionals.join(" ").trim();
  if (prompt.length === 0) {
    throw deps.usageError("Missing <prompt> argument for `kiln run`", DISPATCH_COMMAND_HELP.run);
  }

  const preset = validateEnumFlag(
    parsed.values.preset,
    EXPRESS_PRESETS,
    "preset",
    DISPATCH_COMMAND_HELP.run,
    deps,
  );
  const autonomy = validateEnumFlag(
    parsed.values.autonomy,
    AUTONOMY_MODES,
    "autonomy",
    DISPATCH_COMMAND_HELP.run,
    deps,
  );
  const priority = validateEnumFlag(
    parsed.values.priority,
    PRIORITIES,
    "priority",
    DISPATCH_COMMAND_HELP.run,
    deps,
  );
  const workspaceMode = validateEnumFlag(
    parsed.values["workspace-mode"],
    WORKSPACE_MODES,
    "workspace-mode",
    DISPATCH_COMMAND_HELP.run,
    deps,
  );

  const conn = await resolveOnlineConnection(
    options,
    parsed.values["kiln-home"],
    parsed.values.port,
    parsed.values.host,
    DISPATCH_COMMAND_HELP.run,
    deps,
  );

  const scope = parsed.values.scope
    ? parsed.values.scope
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const bodyPayload: Record<string, unknown> = {
    prompt,
    ...(parsed.values.id ? { id: assertSafeSegment(parsed.values.id, "taskId") } : {}),
    ...(parsed.values.space ? { space: assertSafeSegment(parsed.values.space, "space") } : {}),
    ...(preset ? { preset } : {}),
    ...(autonomy ? { autonomy } : {}),
    ...(priority ? { priority } : {}),
    ...(workspaceMode ? { workspace_mode: workspaceMode } : {}),
    ...(scope && scope.length > 0 ? { scope } : {}),
    ...(parsed.values["accept-cmd"] ? { accept_cmd: parsed.values["accept-cmd"] } : {}),
  };

  const res = await deps.fetchWithTimeout(
    conn.fetchImpl,
    `${conn.baseUrl}/api/tasks/express`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyPayload),
    },
    API_TIMEOUT_MS,
  );
  const rawText = await res.text();
  let jsonBody: unknown = null;
  try {
    jsonBody = rawText ? (JSON.parse(rawText) as unknown) : null;
  } catch {
    jsonBody = null;
  }

  if (!res.ok) {
    if (parsed.values.json && jsonBody) {
      io.out(JSON.stringify(jsonBody, null, 2));
    } else {
      const msg =
        jsonBody &&
        typeof jsonBody === "object" &&
        "message" in jsonBody &&
        typeof (jsonBody as { message: unknown }).message === "string"
          ? (jsonBody as { message: string }).message
          : `HTTP ${res.status}`;
      io.err(msg);
    }
    return { exitCode: 1, stdout: io.getStdout(), stderr: io.getStderr(), data: jsonBody };
  }

  if (parsed.values.json) {
    io.out(JSON.stringify(jsonBody, null, 2));
  } else {
    const typed = jsonBody as {
      card: { id: string; space: string; autonomy?: string };
      state: { status: string; stage: string | null };
    };
    io.out(
      `Dispatched ${typed.card.id} (${typed.card.space}, status=${typed.state.status}, autonomy=${typed.card.autonomy ?? "cruise"})`,
    );
  }
  return { exitCode: 0, stdout: io.getStdout(), stderr: io.getStderr(), data: jsonBody };
}

export async function handleDispatch(
  args: readonly string[],
  options: DispatchRuntimeOptions,
  io: DispatchIo,
  deps: CliDispatchDeps,
): Promise<DispatchResult> {
  const parsed = parseArgs({
    args: [...args],
    options: {
      file: { type: "string", short: "f" },
      space: { type: "string" },
      preset: { type: "string" },
      autonomy: { type: "string" },
      port: { type: "string", short: "p" },
      host: { type: "string" },
      "kiln-home": { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (parsed.values.help) {
    io.out(DISPATCH_COMMAND_HELP.dispatch);
    return { exitCode: 0, stdout: io.getStdout(), stderr: io.getStderr() };
  }

  const preset = validateEnumFlag(
    parsed.values.preset,
    EXPRESS_PRESETS,
    "preset",
    DISPATCH_COMMAND_HELP.dispatch,
    deps,
  );
  const autonomy = validateEnumFlag(
    parsed.values.autonomy,
    AUTONOMY_MODES,
    "autonomy",
    DISPATCH_COMMAND_HELP.dispatch,
    deps,
  );

  let rawJsonText = "";
  if (parsed.values.file) {
    rawJsonText = fs.readFileSync(parsed.values.file, "utf8");
  } else if (options.stdin !== undefined) {
    rawJsonText = options.stdin;
  } else if (!process.stdin.isTTY) {
    rawJsonText = fs.readFileSync(0, "utf8");
  }

  if (rawJsonText.trim().length === 0) {
    throw deps.usageError(
      "Missing dispatch JSON input (pass --file <path> or pipe JSON via stdin)",
      DISPATCH_COMMAND_HELP.dispatch,
    );
  }

  let payload: Record<string, unknown>;
  try {
    const parsedJson = JSON.parse(rawJsonText) as unknown;
    if (Array.isArray(parsedJson)) {
      payload = { tasks: parsedJson };
    } else if (parsedJson && typeof parsedJson === "object") {
      payload = { ...(parsedJson as Record<string, unknown>) };
    } else {
      throw new Error("expected JSON object or task array");
    }
  } catch (err) {
    throw deps.usageError(
      `Invalid dispatch JSON: ${err instanceof Error ? err.message : String(err)}`,
      DISPATCH_COMMAND_HELP.dispatch,
    );
  }

  if (parsed.values.space) {
    payload.space = assertSafeSegment(parsed.values.space, "space");
  }
  if (preset) payload.preset = preset;
  if (autonomy) payload.autonomy = autonomy;

  const conn = await resolveOnlineConnection(
    options,
    parsed.values["kiln-home"],
    parsed.values.port,
    parsed.values.host,
    DISPATCH_COMMAND_HELP.dispatch,
    deps,
  );

  const res = await deps.fetchWithTimeout(
    conn.fetchImpl,
    `${conn.baseUrl}/api/tasks/dispatch`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
    API_TIMEOUT_MS,
  );
  if (!res.ok) {
    io.err(await deps.readErrorMessage(res));
    return { exitCode: 1, stdout: io.getStdout(), stderr: io.getStderr() };
  }

  const body = (await res.json()) as {
    ok: true;
    tasks: Array<{ card: { id: string; title: string; space: string } }>;
    key_to_task_id: Record<string, string>;
  };

  if (parsed.values.json) {
    io.out(JSON.stringify(body, null, 2));
  } else {
    io.out(
      `Dispatched ${body.tasks.length} task(s): ${body.tasks.map((t) => t.card.id).join(", ")}`,
    );
  }
  return { exitCode: 0, stdout: io.getStdout(), stderr: io.getStderr(), data: body };
}

interface WatchTaskRow {
  id: string;
  title: string;
  status: string;
  stage: string | null;
  delivered_ref?: string;
}

async function fetchValidEvidencePaths(
  fetchImpl: typeof fetch,
  baseUrl: string,
  taskId: string,
  fetchWithTimeoutFn: CliDispatchDeps["fetchWithTimeout"],
): Promise<string[]> {
  try {
    const res = await fetchWithTimeoutFn(
      fetchImpl,
      `${baseUrl}/api/tasks/${encodeURIComponent(taskId)}`,
      { method: "GET" },
      API_TIMEOUT_MS,
    );
    if (!res.ok) return [];
    const detail = (await res.json()) as {
      runs?: Array<{
        acceptReport?: { evidence_files?: Array<{ path?: string; valid?: boolean }> };
      }>;
    };
    const out: string[] = [];
    for (const run of detail.runs ?? []) {
      for (const ev of run.acceptReport?.evidence_files ?? []) {
        if (ev.valid && typeof ev.path === "string" && ev.path.length > 0) {
          out.push(ev.path);
        }
      }
    }
    return Array.from(new Set(out));
  } catch {
    return [];
  }
}

export async function handleWatch(
  args: readonly string[],
  options: DispatchRuntimeOptions,
  io: DispatchIo,
  deps: CliDispatchDeps,
): Promise<DispatchResult> {
  const parsed = parseArgs({
    args: [...args],
    options: {
      "timeout-sec": { type: "string" },
      "poll-ms": { type: "string" },
      port: { type: "string", short: "p" },
      host: { type: "string" },
      "kiln-home": { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: true,
  });

  if (parsed.values.help) {
    io.out(DISPATCH_COMMAND_HELP.watch);
    return { exitCode: 0, stdout: io.getStdout(), stderr: io.getStderr() };
  }

  if (parsed.positionals.length === 0) {
    throw deps.usageError("Missing <task-id...> for `kiln watch`", DISPATCH_COMMAND_HELP.watch);
  }
  const watchIds = parsed.positionals.map((id) => assertSafeSegment(id, "taskId"));

  const timeoutSecRaw = parsed.values["timeout-sec"];
  const timeoutSec =
    timeoutSecRaw !== undefined ? Number(timeoutSecRaw) : DEFAULT_WATCH_TIMEOUT_SEC;
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    throw deps.usageError("Invalid --timeout-sec value", DISPATCH_COMMAND_HELP.watch);
  }
  const pollMsRaw = parsed.values["poll-ms"];
  const pollMs = pollMsRaw !== undefined ? Number(pollMsRaw) : DEFAULT_WATCH_POLL_MS;
  if (!Number.isFinite(pollMs) || pollMs < 10) {
    throw deps.usageError("Invalid --poll-ms value (expected >= 10)", DISPATCH_COMMAND_HELP.watch);
  }

  const conn = await resolveOnlineConnection(
    options,
    parsed.values["kiln-home"],
    parsed.values.port,
    parsed.values.host,
    DISPATCH_COMMAND_HELP.watch,
    deps,
  );

  const deadline = Date.now() + timeoutSec * 1_000;
  const lastSignature = new Map<string, string>();

  while (true) {
    const res = await deps.fetchWithTimeout(
      conn.fetchImpl,
      `${conn.baseUrl}/api/bootstrap`,
      { method: "GET" },
      API_TIMEOUT_MS,
    );
    if (!res.ok) {
      io.err(await deps.readErrorMessage(res));
      return { exitCode: 1, stdout: io.getStdout(), stderr: io.getStderr() };
    }
    const boot = (await res.json()) as {
      tasks: WatchTaskRow[];
      pendingDecisions: PendingDecision[];
    };
    const taskMap = new Map(boot.tasks.map((t) => [t.id, t]));
    const decisionByTask = new Map(boot.pendingDecisions.map((d) => [d.task_id, d]));

    const missing = watchIds.filter((id) => !taskMap.has(id));
    if (missing.length > 0) {
      io.err(`Task(s) not found: ${missing.join(", ")}`);
      return { exitCode: 1, stdout: io.getStdout(), stderr: io.getStderr() };
    }

    const watchedRows = watchIds.map((id) => taskMap.get(id)!);
    for (const row of watchedRows) {
      const sig = `${row.status}:${row.stage ?? "-"}`;
      if (lastSignature.get(row.id) !== sig) {
        lastSignature.set(row.id, sig);
        if (!parsed.values.json) {
          io.out(`[${row.id}] status=${row.status}${row.stage ? ` stage=${row.stage}` : ""}`);
        }
      }
    }

    const waitingRow = watchedRows.find((r) => r.status === "waiting");
    if (waitingRow) {
      const dec = decisionByTask.get(waitingRow.id);
      const outData = { outcome: "waiting", task: waitingRow, decision: dec ?? null };
      if (parsed.values.json) {
        io.out(JSON.stringify(outData, null, 2));
      } else if (dec) {
        io.out(deps.formatPendingDecisionBlock(dec).join("\n"));
        const rec = dec.options.find((o) => o.recommended) ?? dec.options[0];
        if (rec) {
          io.out(`Resume via: kiln decide ${waitingRow.id} --option ${rec.id}`);
        }
      }
      return { exitCode: 2, stdout: io.getStdout(), stderr: io.getStderr(), data: outData };
    }

    const cancelledRow = watchedRows.find((r) => r.status === "cancelled");
    if (cancelledRow) {
      const outData = { outcome: "cancelled", tasks: watchedRows };
      if (parsed.values.json) {
        io.out(JSON.stringify(outData, null, 2));
      } else {
        io.err(`Task ${cancelledRow.id} was cancelled.`);
      }
      return { exitCode: 1, stdout: io.getStdout(), stderr: io.getStderr(), data: outData };
    }

    if (watchedRows.every((r) => r.status === "done")) {
      const enriched = await Promise.all(
        watchedRows.map(async (row) => ({
          ...row,
          evidence_paths: await fetchValidEvidencePaths(
            conn.fetchImpl,
            conn.baseUrl,
            row.id,
            (...fetchArgs) => deps.fetchWithTimeout(...fetchArgs),
          ),
        })),
      );
      const outData = { outcome: "done", tasks: enriched };
      if (parsed.values.json) {
        io.out(JSON.stringify(outData, null, 2));
      } else {
        for (const item of enriched) {
          const evNote =
            item.evidence_paths.length > 0 ? ` evidence=${item.evidence_paths.join(",")}` : "";
          io.out(
            `Done: ${item.id}${item.delivered_ref ? ` (${item.delivered_ref})` : ""}${evNote}`,
          );
        }
      }
      return { exitCode: 0, stdout: io.getStdout(), stderr: io.getStderr(), data: outData };
    }

    if (Date.now() >= deadline) {
      io.err(`Watch timed out after ${timeoutSec}s`);
      return { exitCode: 1, stdout: io.getStdout(), stderr: io.getStderr() };
    }

    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
