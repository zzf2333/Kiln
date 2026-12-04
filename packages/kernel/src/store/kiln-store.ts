import fs from "node:fs";
import path from "node:path";
import {
  CardContractSchema,
  DevicesConfigSchema,
  DraftCardSchema,
  LedgerFileSchema,
  LimitsConfigSchema,
  PRIORITY_RANK,
  PricingConfigSchema,
  ProvidersConfigSchema,
  RemoteConfigSchema,
  RosterConfigSchema,
  RunEventSchema,
  RunMetaSchema,
  SpaceConfigSchema,
  StateEventSchema,
  TaskCardSchema,
  WorkflowsConfigSchema,
  createDefaultBuiltinRosterMetadata,
  createDefaultProvidersConfig,
  createDefaultWorkflowTemplates,
  createDefaultWorkflowsConfig,
  parseFrontmatterMarkdown,
  type DevicesConfig,
  type DraftCard,
  type LedgerFile,
  type LimitsConfig,
  type PricingConfig,
  type ProvidersConfig,
  type RemoteConfig,
  type RosterConfig,
  type RosterEntry,
  type RunEvent,
  type RunMeta,
  type SpaceConfig,
  type StageId,
  type StateEvent,
  type TaskCard,
  type TaskStatus,
  type WorkflowsConfig,
} from "@kiln/protocol";
import {
  appendNdjsonLine,
  ensureDir,
  readNdjsonValidated,
  readYamlOptional,
  readYamlValidated,
  writeFileAtomic,
  writeYamlAtomic,
  type AnyZodType,
} from "./fs-atomic.js";
import { backfillMissingDoneDigests, computeDoneDigestJson } from "./done-digest.js";
import { KilnPaths, assertSafeSegment, type KilnConfigName } from "./paths.js";
import { rebuildKilnIndexFromDisk } from "./rebuild-index.js";
import {
  KilnSqliteIndex,
  type AcquireHostPathLocksResult,
  type AcquireStageLeaseResult,
  type HostPathLockRow,
  type StageLeaseRow,
  type TaskIndexRow,
  type TaskTokenTotals,
  type UsageTurnRow,
} from "./sqlite.js";
import {
  ChatUsageDiskEntrySchema,
  STAGE_ORDER,
  deriveTaskStatus,
  isTerminalStatus,
  syncChatUsageBeforeTaskDelete,
  toUsageTurnRow,
  uniqueArchivePath,
  type BumpContractVersionInput,
  type BumpContractVersionResult,
  type DerivedTaskState,
  type SubmitReceiptInput,
  type SubmitReceiptResult,
} from "./task-projection.js";

export {
  deriveTaskStatus,
  type BumpContractVersionInput,
  type BumpContractVersionResult,
  type DerivedTaskState,
  type SubmitReceiptInput,
  type SubmitReceiptResult,
};

const CONFIG_SCHEMAS = {
  limits: LimitsConfigSchema,
  pricing: PricingConfigSchema,
  remote: RemoteConfigSchema,
  devices: DevicesConfigSchema,
  providers: ProvidersConfigSchema,
  roster: RosterConfigSchema,
  workflows: WorkflowsConfigSchema,
} as const;

type AnyKilnConfigValue =
  | LimitsConfig
  | PricingConfig
  | RemoteConfig
  | DevicesConfig
  | ProvidersConfig
  | RosterConfig
  | WorkflowsConfig;

const RESTRICTED_CONFIG_NAMES: ReadonlySet<KilnConfigName> = new Set(["remote", "devices"]);

export class KilnStore {
  readonly paths: KilnPaths;
  private _sqlite: KilnSqliteIndex | null = null;

  constructor(options: { kilnHome?: string } = {}) {
    this.paths = new KilnPaths(options.kilnHome);
    if (fs.existsSync(this.paths.indexSqlite)) {
      this._sqlite = new KilnSqliteIndex(this.paths.indexSqlite);
      backfillMissingDoneDigests(this.paths, this._sqlite);
    } else {
      this.rebuildIndexFromDisk();
    }
  }

  /**
   * Active SQLite derived index handle. Throws if the store has been closed.
   */
  get sqlite(): KilnSqliteIndex {
    if (!this._sqlite) {
      throw new Error("KilnStore is closed");
    }
    return this._sqlite;
  }

  createTask(card: TaskCard, briefMarkdown: string): void {
    const parsed = TaskCardSchema.parse(card);
    assertSafeSegment(parsed.space, "space");
    const cardPath = this.paths.cardYaml(parsed.id);
    if (fs.existsSync(cardPath)) {
      throw new Error(`Task "${parsed.id}" already exists at ${cardPath}`);
    }

    writeYamlAtomic(cardPath, parsed, TaskCardSchema);
    writeFileAtomic(this.paths.briefMd(parsed.id), briefMarkdown);
    appendNdjsonLine(
      this.paths.stateEventsNdjson(parsed.id),
      StateEventSchema.parse({ type: "queued", at: parsed.created_at }),
    );

    this.sqlite.upsertTaskIndex({
      id: parsed.id,
      space: parsed.space,
      parent_id: parsed.parent ?? null,
      title: parsed.title,
      priority: parsed.priority,
      effective_priority: parsed.priority,
      track: parsed.track,
      workspace_mode: parsed.workspace_mode,
      status: "queued",
      contract_version: parsed.contract_version,
      created_at: parsed.created_at,
      updated_at: parsed.updated_at,
    });
  }

  readTaskCard(taskId: string): TaskCard {
    return readYamlValidated(this.paths.cardYaml(taskId), TaskCardSchema);
  }

  readStateEvents(taskId: string): StateEvent[] {
    assertSafeSegment(taskId, "taskId");
    return readNdjsonValidated(this.paths.stateEventsNdjson(taskId), StateEventSchema);
  }

  getTaskIndex(taskId: string): TaskIndexRow | null {
    return this.sqlite.getTaskIndex(taskId);
  }

  listTasks(filter?: { space?: string; status?: TaskStatus }): TaskIndexRow[] {
    return this.sqlite.listTaskIndices(filter);
  }

  /**
   * Persists `RUN.yaml` (including `session_ref` & `contract_version`) and optional `HANDOFF.md`
   * BEFORE attempting to acquire the SQLite stage lease.
   * Does not advance task state if lease acquisition fails.
   */
  persistRunBeforeDispatch(
    runMeta: RunMeta,
    runDirName: string,
    handoffMarkdown?: string,
  ): AcquireStageLeaseResult {
    const parsed = RunMetaSchema.parse(runMeta);
    const taskIndex = this.sqlite.getTaskIndex(parsed.task_id);
    if (!taskIndex) {
      throw new Error(`Cannot dispatch run for unknown task "${parsed.task_id}"`);
    }
    if (parsed.contract_version !== taskIndex.contract_version) {
      throw new Error(
        `Cannot dispatch run "${parsed.run_id}" for task "${parsed.task_id}": contract_version ${parsed.contract_version} does not match current contract_version ${taskIndex.contract_version}`,
      );
    }

    const runYamlPath = this.paths.runYaml(parsed.task_id, runDirName);
    const existingMeta = readYamlOptional(runYamlPath, RunMetaSchema);
    if (existingMeta && existingMeta.run_id !== parsed.run_id) {
      throw new Error(
        `Run directory "${runDirName}" already belongs to run "${existingMeta.run_id}"`,
      );
    }

    writeYamlAtomic(runYamlPath, parsed, RunMetaSchema);
    if (handoffMarkdown !== undefined) {
      writeFileAtomic(this.paths.handoffMd(parsed.task_id, runDirName), handoffMarkdown);
    }

    const leaseResult = this.sqlite.acquireStageLease({
      task_id: parsed.task_id,
      run_id: parsed.run_id,
      stage: parsed.stage,
      round: parsed.round,
      contract_version: parsed.contract_version,
      session_ref: JSON.stringify(parsed.session_ref),
      started_at: parsed.started_at,
      heartbeat_at: parsed.started_at,
    });

    if (!leaseResult.acquired) {
      return leaseResult;
    }

    const runningEvent = StateEventSchema.parse({
      type: "running",
      at: parsed.started_at,
      stage: parsed.stage,
      ...(parsed.step_index !== undefined ? { step_index: parsed.step_index } : {}),
      round: parsed.round,
      run_id: parsed.run_id,
    });
    appendNdjsonLine(this.paths.stateEventsNdjson(parsed.task_id), runningEvent);
    this.sqlite.updateTaskStatusAndPriority(parsed.task_id, {
      status: "running",
      done_digest_json: null,
      last_agent: parsed.agent,
      last_model: parsed.model,
      updated_at: parsed.started_at,
    });

    return { acquired: true };
  }

  /**
   * Validates the active stage lease atomically inside SQLite and writes `RECEIPT.md`
   * on commit, or archives stale/mismatched receipts into `history/` without advancing state.
   */
  submitReceipt(params: SubmitReceiptInput): SubmitReceiptResult {
    const taskId = assertSafeSegment(params.taskId, "taskId");
    const runId = assertSafeSegment(params.runId, "runId");
    const runDirName = assertSafeSegment(params.runDirName, "runDirName");
    const timestamp = params.now ?? new Date().toISOString();

    const dirRunMeta = readYamlValidated(this.paths.runYaml(taskId, runDirName), RunMetaSchema);
    if (dirRunMeta.task_id !== taskId || dirRunMeta.run_id !== runId) {
      throw new Error(
        `Run directory "${runDirName}" belongs to (${dirRunMeta.task_id}, ${dirRunMeta.run_id}), cannot submit receipt for (${taskId}, ${runId})`,
      );
    }

    if (dirRunMeta.contract_version === params.contractVersion) {
      const committedReceiptPath = this.sqlite.transaction((): string | null => {
        const { committed } = this.sqlite.completeStageLease(
          taskId,
          runId,
          params.contractVersion,
          timestamp,
        );
        if (!committed) {
          return null;
        }
        const receiptPath = this.paths.receiptMd(taskId, runDirName);
        writeFileAtomic(receiptPath, params.markdown);
        return receiptPath;
      });

      if (committedReceiptPath !== null) {
        return { accepted: true, receiptPath: committedReceiptPath };
      }
    }

    const historyDir = this.paths.runHistoryDir(taskId, runDirName);
    ensureDir(historyDir);
    const archivedPath = uniqueArchivePath(historyDir, `${runId}-stale-${Date.now()}`);
    writeFileAtomic(archivedPath, params.markdown);

    return {
      accepted: false,
      archivedPath,
      reason: "lease_mismatch_or_expired",
    };
  }

  /**
   * Monotonically increments `contract_version`, merges contract updates, expires active
   * leases bound to prior versions, and moves superseded receipts to `history/`.
   */
  bumpContractVersion(params: BumpContractVersionInput): BumpContractVersionResult {
    const taskId = assertSafeSegment(params.taskId, "taskId");
    const timestamp = params.now ?? new Date().toISOString();
    const card = this.readTaskCard(taskId);
    const oldVersion = card.contract_version;
    const newVersion = oldVersion + 1;

    const acceptCmdChanged =
      params.contractPatch.accept_cmd !== undefined &&
      params.contractPatch.accept_cmd !== card.contract.accept_cmd;
    if (acceptCmdChanged) {
      const suppliedHash = params.acceptFilesHash ?? params.contractPatch.accept_files_hash;
      if (suppliedHash === undefined || suppliedHash === card.contract.accept_files_hash) {
        throw new Error(
          `Cannot update contract.accept_cmd for task "${taskId}" without supplying a new accept_files_hash`,
        );
      }
    }

    const mergedContract = CardContractSchema.parse({
      ...card.contract,
      ...params.contractPatch,
      ...(params.acceptFilesHash !== undefined
        ? { accept_files_hash: params.acceptFilesHash }
        : {}),
    });

    const updatedCard = TaskCardSchema.parse({
      ...card,
      contract_version: newVersion,
      contract: mergedContract,
      updated_at: timestamp,
    });

    writeYamlAtomic(this.paths.cardYaml(taskId), updatedCard, TaskCardSchema);

    const contractEvent = StateEventSchema.parse({
      type: "contract_updated",
      at: timestamp,
      from_version: oldVersion,
      to_version: newVersion,
      affected_stages: params.affectedStages,
    });
    appendNdjsonLine(this.paths.stateEventsNdjson(taskId), contractEvent);

    this.sqlite.expireActiveLeaseByTask(taskId, timestamp, "expired");
    const derivedAfterBump = deriveTaskStatus(updatedCard, this.readStateEvents(taskId));
    this.sqlite.updateTaskStatusAndPriority(taskId, {
      status: derivedAfterBump.status,
      contract_version: newVersion,
      ...(derivedAfterBump.status !== "done" ? { done_digest_json: null } : {}),
      updated_at: timestamp,
    });

    const affectedSet = new Set(params.affectedStages);
    const minAffectedOrder =
      params.affectedStages.length > 0
        ? Math.min(...params.affectedStages.map((s) => STAGE_ORDER[s]))
        : -1;

    const archivedReceipts: string[] = [];
    const runsDir = this.paths.runsDir(taskId);
    if (fs.existsSync(runsDir)) {
      for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const runDirName = assertSafeSegment(entry.name, "runDirName");
        const receiptPath = this.paths.receiptMd(taskId, runDirName);
        if (!fs.existsSync(receiptPath)) continue;

        const meta = readYamlOptional(this.paths.runYaml(taskId, runDirName), RunMetaSchema);

        let runId: string;
        let runContractVersion: number;
        let stageMatch: boolean;

        if (meta) {
          runId = meta.run_id;
          runContractVersion = meta.contract_version;
          stageMatch =
            params.affectedStages.length === 0 ||
            affectedSet.has(meta.stage) ||
            STAGE_ORDER[meta.stage] >= minAffectedOrder;
        } else {
          const parsedFm = parseFrontmatterMarkdown(fs.readFileSync(receiptPath, "utf8"));
          const rawRunId = parsedFm.frontmatter.run_id;
          const rawVer = parsedFm.frontmatter.contract_version;
          if (typeof rawRunId !== "string" || typeof rawVer !== "number") {
            continue;
          }
          runId = rawRunId;
          runContractVersion = rawVer;
          stageMatch = true;
        }

        if (runContractVersion < newVersion && stageMatch) {
          const historyDir = this.paths.runHistoryDir(taskId, runDirName);
          ensureDir(historyDir);
          const destPath = uniqueArchivePath(
            historyDir,
            `${assertSafeSegment(runId, "runId")}-superseded-v${runContractVersion}`,
          );
          fs.renameSync(receiptPath, destPath);
          archivedReceipts.push(destPath);
        }
      }
    }

    return { newVersion, archivedReceipts };
  }

  /**
   * Validates and appends a state event to `state_events.ndjson`, updates derived task
   * index fields, and expires/cancels active leases when leaving `running`.
   * Never writes fabricated decisions to `decisions.md` or `ledger/`.
   */
  appendStateEvent(taskId: string, event: StateEvent): DerivedTaskState {
    const safeTaskId = assertSafeSegment(taskId, "taskId");
    const parsedEvent = StateEventSchema.parse(event);
    const card = this.readTaskCard(safeTaskId);
    const existingEvents = this.readStateEvents(safeTaskId);

    appendNdjsonLine(this.paths.stateEventsNdjson(safeTaskId), parsedEvent);

    if (
      parsedEvent.type === "cancelled" ||
      (parsedEvent.type === "decided" && parsedEvent.action === "cancel")
    ) {
      this.sqlite.expireActiveLeaseByTask(safeTaskId, parsedEvent.at, "cancelled");
    } else if (
      parsedEvent.type === "queued" ||
      parsedEvent.type === "resumed" ||
      parsedEvent.type === "paused" ||
      parsedEvent.type === "waiting" ||
      parsedEvent.type === "external" ||
      parsedEvent.type === "done" ||
      parsedEvent.type === "decided"
    ) {
      this.sqlite.expireActiveLeaseByTask(safeTaskId, parsedEvent.at, "expired");
    }

    const derived = deriveTaskStatus(card, [...existingEvents, parsedEvent]);
    if (isTerminalStatus(derived.status)) {
      this.sqlite.releaseHostPathLocks(safeTaskId);
    }
    const existingRow = this.sqlite.getTaskIndex(safeTaskId);

    let effectivePriority = derived.priority;
    if (existingRow) {
      const keepInherited =
        existingRow.effective_priority !== existingRow.priority &&
        PRIORITY_RANK[existingRow.effective_priority] < PRIORITY_RANK[derived.priority];
      if (keepInherited) {
        effectivePriority = existingRow.effective_priority;
      }
    }

    this.sqlite.updateTaskStatusAndPriority(safeTaskId, {
      status: derived.status,
      priority: derived.priority,
      effective_priority: effectivePriority,
      track: derived.track,
      contract_version: derived.contractVersion,
      done_digest_json:
        derived.status === "done"
          ? computeDoneDigestJson(this.paths, this.sqlite, safeTaskId)
          : null,
      updated_at: derived.updatedAt,
    });

    return derived;
  }

  /**
   * Validates and appends a run event to `runs/<runDirName>/events.ndjson`.
   * When `event.kind === "usage"`, idempotently records the turn in `usage_turns`.
   */
  recordRunEvent(taskId: string, runDirName: string, event: RunEvent): void {
    const safeTaskId = assertSafeSegment(taskId, "taskId");
    const safeRunDir = assertSafeSegment(runDirName, "runDirName");
    const parsedEvent = RunEventSchema.parse(event);

    let usageRunMeta: RunMeta | null = null;
    if (parsedEvent.kind === "usage") {
      const runMeta = readYamlValidated(this.paths.runYaml(safeTaskId, safeRunDir), RunMetaSchema);
      if (runMeta.task_id !== safeTaskId) {
        throw new Error(`RUN.yaml task_id "${runMeta.task_id}" does not match "${safeTaskId}"`);
      }
      usageRunMeta = runMeta;
    }

    appendNdjsonLine(this.paths.runEventsNdjson(safeTaskId, safeRunDir), parsedEvent);

    if (parsedEvent.kind === "usage" && usageRunMeta !== null) {
      this.sqlite.upsertUsageTurn(
        toUsageTurnRow(
          {
            runId: usageRunMeta.run_id,
            taskId: safeTaskId,
            stage: usageRunMeta.stage,
            rosterRole: usageRunMeta.roster_role ?? null,
            sessionReused: Boolean(usageRunMeta.session_reused),
          },
          parsedEvent,
        ),
      );
    }
  }

  /**
   * Persists an interactive chat/recon `usage` event to `~/.kiln/usage/chat-usage.ndjson`
   * and upserts it into `usage_turns` so intake/resolver usage survives SQLite rebuilds.
   */
  recordChatUsage(
    meta: {
      runId: string;
      taskId: string;
      stage: StageId | null;
      rosterRole?: string | null;
      sessionReused?: boolean;
    },
    event: RunEvent,
  ): void {
    const parsedEvent = RunEventSchema.parse(event);
    if (parsedEvent.kind !== "usage") {
      throw new Error(`Expected usage RunEvent, got "${parsedEvent.kind}"`);
    }
    const diskEntry = ChatUsageDiskEntrySchema.parse({
      run_id: meta.runId,
      task_id: meta.taskId,
      stage: meta.stage ?? null,
      roster_role: meta.rosterRole ?? null,
      session_reused: Boolean(meta.sessionReused),
      event: parsedEvent,
    });
    ensureDir(this.paths.usageDir);
    appendNdjsonLine(this.paths.chatUsageNdjson, diskEntry);
    this.sqlite.upsertUsageTurn(
      toUsageTurnRow(
        {
          runId: diskEntry.run_id,
          taskId: diskEntry.task_id,
          stage: diskEntry.stage ?? null,
          rosterRole: diskEntry.roster_role ?? null,
          sessionReused: Boolean(diskEntry.session_reused),
        },
        parsedEvent,
      ),
    );
  }

  readConfig(name: "limits"): LimitsConfig | null;
  readConfig(name: "pricing"): PricingConfig | null;
  readConfig(name: "remote"): RemoteConfig | null;
  readConfig(name: "devices"): DevicesConfig | null;
  readConfig(name: "providers"): ProvidersConfig | null;
  readConfig(name: "roster"): RosterConfig | null;
  readConfig(name: "workflows"): WorkflowsConfig | null;
  readConfig(name: KilnConfigName): AnyKilnConfigValue | null {
    const schema = CONFIG_SCHEMAS[name] as AnyZodType<AnyKilnConfigValue>;
    return readYamlOptional(this.paths.configFile(name), schema);
  }

  writeConfig(name: "limits", data: LimitsConfig): void;
  writeConfig(name: "pricing", data: PricingConfig): void;
  writeConfig(name: "remote", data: RemoteConfig): void;
  writeConfig(name: "devices", data: DevicesConfig): void;
  writeConfig(name: "providers", data: ProvidersConfig): void;
  writeConfig(name: "roster", data: RosterConfig): void;
  writeConfig(name: "workflows", data: WorkflowsConfig): void;
  writeConfig(name: KilnConfigName, data: AnyKilnConfigValue): void {
    const schema = CONFIG_SCHEMAS[name] as AnyZodType<AnyKilnConfigValue>;
    const writeOpts = RESTRICTED_CONFIG_NAMES.has(name) ? { mode: 0o600 } : undefined;
    writeYamlAtomic(this.paths.configFile(name), data, schema, writeOpts);
  }

  readEffectiveProvidersConfig(): ProvidersConfig {
    return this.readConfig("providers") ?? createDefaultProvidersConfig();
  }

  readEffectiveWorkflowsConfig(): WorkflowsConfig {
    const stored = this.readConfig("workflows");
    if (stored !== null) {
      const existingIds = new Set(stored.templates.map((t) => t.id));
      const missingBuiltins = createDefaultWorkflowTemplates().filter(
        (t) => !existingIds.has(t.id),
      );
      if (missingBuiltins.length === 0) {
        return stored;
      }
      return WorkflowsConfigSchema.parse({
        ...stored,
        templates: [...stored.templates, ...missingBuiltins],
      });
    }
    if (fs.existsSync(this.paths.configFile("roster"))) {
      return createDefaultWorkflowsConfig(this.readEffectiveRosterConfig());
    }
    return createDefaultWorkflowsConfig(null);
  }

  readEffectiveRosterConfig(): RosterConfig {
    const roster = this.readConfig("roster");
    if (roster !== null) {
      const defaults = createDefaultBuiltinRosterMetadata();
      let mergedRoster: Record<string, RosterEntry> | null = null;
      for (const [id, defaultEntry] of Object.entries(defaults)) {
        if (!Object.prototype.hasOwnProperty.call(roster.roster, id)) {
          mergedRoster ??= { ...roster.roster };
          mergedRoster[id] = defaultEntry;
        }
      }
      if (!mergedRoster) {
        return roster;
      }
      return {
        ...roster,
        roster: mergedRoster,
      };
    }
    return RosterConfigSchema.parse({
      schema_version: 2,
      roster: createDefaultBuiltinRosterMetadata(),
    });
  }

  readSpace(spaceId: string): SpaceConfig | null {
    return readYamlOptional(this.paths.spaceFile(spaceId), SpaceConfigSchema);
  }

  writeSpace(space: SpaceConfig): void {
    const parsed = SpaceConfigSchema.parse(space);
    assertSafeSegment(parsed.id, "spaceId");
    writeYamlAtomic(this.paths.spaceFile(parsed.id), parsed, SpaceConfigSchema);
  }

  listSpaces(): SpaceConfig[] {
    if (!fs.existsSync(this.paths.spacesDir)) {
      return [];
    }
    const entries = fs.readdirSync(this.paths.spacesDir, { withFileTypes: true });
    const spaces: SpaceConfig[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const safeId = assertSafeSegment(entry.name, "spaceId");
      const space = this.readSpace(safeId);
      if (space) {
        spaces.push(space);
      }
    }
    spaces.sort((a, b) => a.id.localeCompare(b.id));
    return spaces;
  }

  deleteSpace(spaceId: string): boolean {
    const safeId = assertSafeSegment(spaceId, "spaceId");
    const dir = this.paths.spaceDir(safeId);
    if (!fs.existsSync(dir)) {
      return false;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  readLedger(spaceId: string): LedgerFile | null {
    return readYamlOptional(this.paths.ledgerFile(spaceId), LedgerFileSchema);
  }

  writeLedger(ledger: LedgerFile): void {
    const parsed = LedgerFileSchema.parse(ledger);
    assertSafeSegment(parsed.space, "spaceId");
    writeYamlAtomic(this.paths.ledgerFile(parsed.space), parsed, LedgerFileSchema);
  }

  readDraft(draftId: string): DraftCard | null {
    return readYamlOptional(this.paths.draftYaml(draftId), DraftCardSchema);
  }

  writeDraft(draft: DraftCard): void {
    const parsed = DraftCardSchema.parse(draft);
    assertSafeSegment(parsed.id, "draftId");
    writeYamlAtomic(this.paths.draftYaml(parsed.id), parsed, DraftCardSchema);
  }

  readDraftBrief(draftId: string): string | null {
    const safeId = assertSafeSegment(draftId, "draftId");
    try {
      return fs.readFileSync(this.paths.draftBriefMd(safeId), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  writeDraftBrief(draftId: string, markdown: string): void {
    const safeId = assertSafeSegment(draftId, "draftId");
    const briefPath = this.paths.draftBriefMd(safeId);
    if (markdown.trim().length === 0) {
      fs.rmSync(briefPath, { force: true });
      return;
    }
    const content = markdown.endsWith("\n") ? markdown : `${markdown}\n`;
    writeFileAtomic(briefPath, content);
  }

  readDraftResearch(draftId: string): string | null {
    const safeId = assertSafeSegment(draftId, "draftId");
    try {
      return fs.readFileSync(this.paths.draftResearchMd(safeId), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  writeDraftResearch(draftId: string, markdown: string): void {
    const safeId = assertSafeSegment(draftId, "draftId");
    const researchPath = this.paths.draftResearchMd(safeId);
    if (markdown.trim().length === 0) {
      fs.rmSync(researchPath, { force: true });
      return;
    }
    const content = markdown.endsWith("\n") ? markdown : `${markdown}\n`;
    writeFileAtomic(researchPath, content);
  }

  writeTaskResearch(taskId: string, markdown: string): void {
    const safeId = assertSafeSegment(taskId, "taskId");
    const researchPath = this.paths.researchMd(safeId);
    if (markdown.trim().length === 0) {
      return;
    }
    const content = markdown.endsWith("\n") ? markdown : `${markdown}\n`;
    writeFileAtomic(researchPath, content);
  }

  deleteDraft(draftId: string): boolean {
    const safeId = assertSafeSegment(draftId, "draftId");
    const dir = this.paths.draftDir(safeId);
    const chatFile = path.join(this.paths.draftsDir, `${safeId}-chat.ndjson`);
    const dirExists = fs.existsSync(dir);
    const chatExists = fs.existsSync(chatFile);
    if (dirExists) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (chatExists) {
      fs.rmSync(chatFile, { force: true });
    }
    return dirExists || chatExists;
  }

  listDrafts(): DraftCard[] {
    if (!fs.existsSync(this.paths.draftsDir)) {
      return [];
    }
    const entries = fs.readdirSync(this.paths.draftsDir, { withFileTypes: true });
    const drafts: DraftCard[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const draft = this.readDraft(entry.name);
      if (draft) {
        drafts.push(draft);
      }
    }
    drafts.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return drafts;
  }

  getStageLease(taskId: string): StageLeaseRow | null {
    return this.sqlite.getStageLease(taskId);
  }

  listActiveStageLeases(): StageLeaseRow[] {
    return this.sqlite.listActiveStageLeases();
  }

  acquireHostPathLocks(
    taskId: string,
    canonicalPaths: readonly string[],
    now = new Date().toISOString(),
  ): AcquireHostPathLocksResult {
    return this.sqlite.acquireHostPathLocks(taskId, canonicalPaths, now);
  }

  releaseHostPathLocks(taskId: string): number {
    return this.sqlite.releaseHostPathLocks(taskId);
  }

  listHostPathLocks(taskId?: string): HostPathLockRow[] {
    return this.sqlite.listHostPathLocks(taskId);
  }

  listUsageTurns(filter?: { taskId?: string; runId?: string }): UsageTurnRow[] {
    return this.sqlite.listUsageTurns(filter);
  }

  getTaskTotalTokens(taskId: string): TaskTokenTotals {
    return this.sqlite.getTaskTotalTokens(taskId);
  }

  /**
   * Reconstructs `index.sqlite` (and removes stale WAL/SHM files) completely from disk
   * files under `~/.kiln/tasks/`, restoring `tasks_index`, active `stage_leases`,
   * and idempotent `usage_turns`.
   */
  rebuildIndexFromDisk(): void {
    this._sqlite = rebuildKilnIndexFromDisk(
      this.paths,
      (taskId) => this.readStateEvents(taskId),
      this._sqlite,
      () => {
        this._sqlite = null;
      },
    );
  }

  /**
   * Rolls back a partially committed task created during an atomic multi-card split commit.
   */
  deleteTaskOnRollback(taskId: string): void {
    const safeTaskId = assertSafeSegment(taskId, "taskId");
    this.sqlite.deleteTaskIndex(safeTaskId);
    fs.rmSync(this.paths.taskDir(safeTaskId), { recursive: true, force: true });
  }

  /**
   * Permanently deletes a task's disk directory, host backups, and workspace.
   * Preserves historical usage telemetry in `chat-usage.ndjson` / `usage_turns` by default
   * so billing totals survive `rebuildIndexFromDisk()`, unless `purgeUsage: true`.
   */
  deleteTask(
    taskId: string,
    options?: { purgeUsage?: boolean },
  ): {
    deleted: true;
    purgedUsage: boolean;
  } {
    const safeTaskId = assertSafeSegment(taskId, "taskId");
    const purgeUsage = options?.purgeUsage === true;

    syncChatUsageBeforeTaskDelete(this.paths, safeTaskId, purgeUsage);

    this.sqlite.deleteTaskIndex(safeTaskId, { purgeUsage });
    fs.rmSync(this.paths.taskDir(safeTaskId), { recursive: true, force: true });
    fs.rmSync(this.paths.backupDir(safeTaskId), { recursive: true, force: true });
    fs.rmSync(this.paths.workspaceDir(safeTaskId), { recursive: true, force: true });

    return { deleted: true, purgedUsage: purgeUsage };
  }

  close(): void {
    if (this._sqlite) {
      this._sqlite.close();
      this._sqlite = null;
    }
  }
}
