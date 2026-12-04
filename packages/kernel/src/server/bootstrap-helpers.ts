import fs from "node:fs";
import { RunEventSchema, type LedgerFile } from "@kiln/protocol";
import {
  assertSafeSegment,
  readNdjsonValidated,
  type KilnStore,
  type TaskIndexRow,
  type UsageTurnRow,
} from "../store/index.js";

export function loadAllLedgers(
  store: KilnStore,
  extraSpaceIds: Iterable<string> = [],
): Record<string, LedgerFile> {
  const spaceIds = new Set<string>(extraSpaceIds);
  if (fs.existsSync(store.paths.ledgerDir)) {
    for (const entry of fs.readdirSync(store.paths.ledgerDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".yaml")) {
        continue;
      }
      const spaceId = entry.name.slice(0, -".yaml".length);
      spaceIds.add(assertSafeSegment(spaceId, "spaceId"));
    }
  }

  const ledgers: Record<string, LedgerFile> = {};
  for (const spaceId of Array.from(spaceIds).sort()) {
    const file = store.readLedger(spaceId);
    if (file) {
      ledgers[spaceId] = file;
    }
  }
  return ledgers;
}

export function readActiveSoftStallSilentSec(store: KilnStore, taskId: string): number | undefined {
  const runsDir = store.paths.runsDir(taskId);
  if (!fs.existsSync(runsDir)) {
    return undefined;
  }
  const dirNames = fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => assertSafeSegment(e.name, "runDirName"))
    .sort((a, b) => a.localeCompare(b));
  const latestDir = dirNames[dirNames.length - 1];
  if (!latestDir) {
    return undefined;
  }
  const events = readNdjsonValidated(
    store.paths.runEventsNdjson(taskId, latestDir),
    RunEventSchema,
  );
  const lastEv = events[events.length - 1];
  if (lastEv?.kind === "stall_warning" && lastEv.phase === "soft_warning") {
    return lastEv.silentSec;
  }
  return undefined;
}

export function resolveTaskLastAgentModel(
  row: Pick<TaskIndexRow, "last_agent" | "last_model" | "updated_at">,
  lastUsageTurn: UsageTurnRow | undefined,
): { agent?: string; model?: string } {
  const useTurn =
    lastUsageTurn !== undefined && (!row.last_model || lastUsageTurn.recorded_at >= row.updated_at);
  const agent = useTurn ? lastUsageTurn.agent : (row.last_agent ?? lastUsageTurn?.agent);
  const model = useTurn ? lastUsageTurn.model : (row.last_model ?? lastUsageTurn?.model);
  return agent && model ? { agent, model } : {};
}
