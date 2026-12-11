# Changelog

All notable changes to Kiln are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases adhere to semantic versioning (`0.0.x` pre-releases reserve `0.1.0` for the first signed & notarized public GA release).

---

## [Unreleased]

---

## [0.0.11] - 2026-12-10

### Added

- **Slice Review Policy (Default `final_only`), Parent Coverage Deduplication & Integration Self-Heal**:
  - Added `SLICE_REVIEW_POLICIES` (`final_only` default / `tiered_dedup` / `every_slice`) in `@kiln/protocol`, persisted in `workflows.yaml` (`slice_review_policy`) and configurable from the `WorkflowView` top control strip.
  - Added `slice-review-policy.ts` and `orchestrator-subtask-barrier.ts`: fail-closed Git-verified parent review coverage (`base_ref_sha..HEAD` ancestor + zero-merge-commit check) emits `stage_fast_forwarded(reason="all_slices_reviewed")` to skip redundant parent `review` while targeting `nextWorkflowStepAfter("review")` (never skipping `accept`); partial coverage injects incremental review guidance.
  - Upgraded technical parent `integration_verify_failed` failures (`scopeOk && frozenFilesChanged.length === 0 && invariantsOk !== false`) to auto-recover through parent `implement` → `advisor` before escalating to human waiting.
- **Opt-In Card/Subtask Token Soft Cap (Default Off)**:
  - Added `LimitsConfig.enforce_card_token_limit` (default off) and optional `CardLimits.max_tokens` (`token-cap-policy.ts`) with synchronized switches in `WorkflowView` and `SettingsView → Limits`.
  - Removed `* 0.8 / count` child token starvation (children remain unlimited by default or inherit parent cap when opted in), replaced fixed `+250k` resume bumps with capped dynamic headroom (`<= 2M`), added `raw-token-salvage.ts` with dynamic `computeRawTokenBump`, and corrected review/accept token-cap escalation copy.
- **Background Approval Notifications (Desktop Native + Web Badge)**:
  - Added `DesktopDecisionNotifier` (`apps/desktop/src/decision-notifier.ts`): seeds existing pending decisions on startup, deduplicates across SSE reconnects via a 500-ID LRU set, retains strong references to active Electron `Notification` instances until `click`/`close`, triggers native notifications + macOS Dock bounce / window flash when unfocused, and deep-links clicks straight to `/#task=<taskId>`.
  - Added `useDecisionNotifications` (`apps/web/src/lib/decisionNotifications.ts`) for live `(N 待决) Kiln` browser tab titles and background Web Notifications (suppressed inside `KilnDesktop` Electron hosts to avoid duplicate banners).
- **Advisor Sovereignty, Cross-Backend Headless Isolation & `kiln diagnose`**:
  - Inverted escalation sovereignty (`sovereignty.ts`) to default technical blockers and agent questions to `advisor`, reserving human waiting for the 5 Human-Only Redlines, with bounded advisor `contract_amendment` and plain-language `DecisionBox` / `decision-copy.ts` prompts.
  - Added cross-backend headless isolation across `codex_app_server`, `claude_direct`, `pi_rpc`, and `acp`, plus read-only `kiln diagnose` telemetry, `probe-check-proxy`, and OpenRouter pricing sync.
- **V7 Precision Ledger UI, 2D Kinetic Flow & Subtask Wave Rollup**:
  - Rebuilt task details around a 2D SVG kinetic flow rail with embedded subtask topology waves, parent requirement rollup (hiding internal child slices on outer views while surfacing child decisions atop parent `DetailView`), V7 stage/usage ledgers, full-width adaptive workspace layout, and Desktop `Cmd+R` / `Shift+Cmd+R` reload shortcuts.
- **True In-Place Same-Run Soft Steer, Overnight Cold Advisor & Draft PR Hold**:
  - Added `orchestrator-in-place-steer.ts` keeping the same `runDir`, `runId`, `KILN_RUN_TOKEN`, and SQLite lease across live `Enter` (`即时切入`) interrupts, plus `overnight` cold advisor timeout routing (`overnight-advisor.ts`), `PR_DRAFT.md`, and `--draft` PR creation.
  - Added zero-paid-token release gate `scripts/accept-gate.mjs` and monotonic dead-code / architecture checks (`scripts/check-dead-code.mjs`, `scripts/check-architecture.mjs`).

### Changed

- **V1 `roles.yaml` Complete Removal & Roster/Workflow Convergence**:
  - Removed all V1 `roles.yaml` config files, upgrade/read/write branches, API fields (`role_overrides`), and `createDefaultRolesConfig`; runtime routing now resolves exclusively through `workflows.yaml` + `roster.yaml`.
- **SQLite Persistent Done Digest & Zero-Scan `/api/bootstrap`**:
  - Added `done_digest_json`, `last_agent`, and `last_model` columns (100% rebuildable from disk) to SQLite `tasks_index` (`sqlite-schema.ts`, `done-digest.ts`, `task-projection.ts`, `rebuild-index.ts`), eliminating synchronous directory scans from `GET /api/bootstrap`.
- **Stage Ordering & Atomic Git Delivery**:
  - Aligned default L2 automation order to `implement → verify → accept → review` (with `parallel_verify` support) and switched local branch merge to atomic `update-ref` CAS + `merge --ff-only`.
- **Unified Task Commit Pipeline & `RunRuntimeTracker`**:
  - Extracted `commitTaskCardsBatch` (`task-commit.ts`) and consolidated `runId`-indexed orchestrator maps into `RunRuntimeTracker`.

### Performance

- **Server Run Projection Cache & On-Demand Raw Runs**:
  - Added 256-slot 6-file `(mtimeMs, size)` LRU cache (`run-detail-projection.ts`) and compact default `GET /api/tasks/:id` responses (`667 KB → 244 KB`, `-63.4%` on a 10-run slice; `?includeRaw=1` preserves full output), paired with on-demand `GET /api/tasks/:id/runs/:dirName` (`~3 ms`) for expanded `HANDOFF.md` / raw event streams.
- **Renderer CPU/Memory Relief & Bundle Minification**:
  - Added `useBackgroundAnimationPause` + `background-pause.css` to freeze all 34 infinite CSS animations when hidden or unfocused past a 2s grace period.
  - Isolated `rate.tick` into `useKilnLiveRates()` (`useSyncExternalStore` + shallow equality no-op), batched streaming `run.event` frames (100ms, 200-item cap with delta/thinking coalescing), throttled `usage` reloads to 10s, and added active-family pinned 16-card `taskDetails` LRU.
  - Split `DetailView`, `WorkflowView`, `SettingsView`, and `IntakeView` with `React.lazy` + error boundary (Web entry JS `1,118 KB → 429 KB`, gzip `324 KB → 132 KB`) and enabled `minify: true` for Desktop bundled runtimes (`kiln-cli.mjs` `3.37 MB → 1.83 MB`, `kiln-mcp.mjs` `981 KB → 496 KB`).

### Verification

- Full workspace gate green: **164 test files / 920 tests** (`pnpm test`), `pnpm check` (Oxfmt + Oxlint + architecture + dead-code), `pnpm typecheck`, `pnpm build`, and `pnpm smoke` (`5/5`).

---

## [0.0.10] - 2026-12-03

### Added

- **Express Zero-Step Launch (`⌘K` / `kiln run`) & Batch DAG Scheduling (`kiln dispatch` / `kiln watch`)**:
  - Added `POST /api/tasks/express`, `POST /api/tasks/dispatch` (atomic 3-color DFS cycle detection + batch rollback), `CommandPalette` (`⌘K` + `⌘Enter`) inline Express bar with auto-fallback prefill into `IntakeView` on `409 express_requires_clarification`, CLI commands (`kiln run`, `kiln dispatch`, `kiln watch` exiting `0/2/1` on `done/waiting/cancelled`), and `.agents/skills/kiln-orchestrate/SKILL.md`.
- **Workflow 3-Tier Quick Lineup (`WorkflowQuickTierBar`) & Paseo Adapter Retirement**:
  - Retired the legacy `Paseo` bridge/adapter completely across `@kiln/protocol`, `@kiln/kernel`, `@kiln/cli`, `apps/web`, and `verify-kiln`, converging strictly on the 4 built-in adapters (`codex_app_server`, `acp`, `pi_rpc`, `claude_direct`).
  - Added `WorkflowQuickTierBar` (`旗舰脑 / 主力手 / 快手`) atop `WorkflowView` while preserving the existing vertical step canvas and auxiliary panel.
- **Zero-Kill Soft Steer (`ExecutionBackend.interruptTurn`) & `900s` Waiting Warm Pool**:
  - Implemented `interruptTurn` across `CodexAppServerBackend` (`turn/interrupt`), `AcpBackend` (`session/cancel` with Fail-Closed timeout kill), `PiRpcBackend` (`abort`), `ClaudeDirectBackend` (`--resume` session preservation), `CompositeBackend`, and `FakeBackend`.
  - Upgraded `steerTask({ interrupt: true })` to gently interrupt active turns on `persistent` stages and re-inject instructions via `WarmSessionPool` (`backend.send()`), paired with `"即时切入"` (`⌘/Ctrl+Enter`) in `DetailActiveRunStage`, while extending `WarmSessionPool` `grantedTtlMs` to `900s` for `wb_ask_decision` waiting tasks.
- **Three-Tier Autonomy Guardrails (`copilot` / `cruise` / `overnight`) & `BoardView` Done Digest**:
  - Added task/workflow `autonomy` modes (`领航 copilot` pausing after `PLAN.md` and before `deliver`; `巡航 cruise` default; `夜航 overnight` bounded conservative auto-adopt for allowlisted low-risk technical blockers with `[overnight_auto_adopted]` audit notes and mandatory `merge_main` hold before touching `main`), `AutonomyModeCapsule` controls, and `DoneCardDigestRow` summaries (`gate_passed`, `evidence_count`, `cache_saved_pct`) on completed Kanban cards.

### Security & Regression Hardening

- Enforced fail-closed `overnight` high-risk review path blocking across glob/parent `scope` patterns (`**`, `packages/**`, etc.) and live Git worktree / `GATE.yaml` / `RECEIPT.md` changes, `host_scoped` Express whitelist validation (`409 missing_host_scope`), `copilot` `opt-rework-plan` second `PLAN.md` confirmation gate, Soft Steer read-only worktree tamper detection across fallback cancel and `dual_synthesis` `inFlightOperations` with unresponsive-turn `consumePromise` deadlock protection, and atomic batch rollback `effective_priority` restoration (**77 test files / 604 tests**, **17 desktop tests**, **5 socket suites / 12 tests**).

---

## [0.0.9] - 2026-12-03

### Added

- **Two-Tier Per-(Task, Stage) Persistent Session Continuity (`L1` + `L2`)**:
  - Upgraded `WarmSessionPool` to isolate sessions per `(taskId, stageSlot)` across `implement`, `verify` (`tester`), shared `plan↔advise`, and Round 2 `review` (`300s` TTL, `6` idle slots max, `< 10` consecutive reuses, `< 60%` context watermark), preserving warm sessions across `/pause` and `/decide(resume)` while evicting immediately on `/decide(cancel|finish|contract_update)`, `/complete`, `wb_plan`, `steer(interrupt)`, `workflow_patched`, and `subtasks_spawned`.
  - Added cross-restart **L2 native disk resume** (`session_resume_mode: "disk_resume"`) across `codex app-server` (`thread/resume` with `resumedBaselinePending` non-doubling delta calibration), `pi --mode rpc` (`--session-dir` + `--session`), `claude stream-json` (`--resume` handshake check), and `ACP` (`session/resume` / `session/load`), with fail-closed L3 cold rotation (`kilnSessionKey` rotation + `KILN_RUN_TOKEN` re-signing) on `SessionResumeUnavailableError`.
  - Enforced strict cold isolation on `accept` (`verifier`), `research`, `triage`, `implement(mode="test_first_lock")`, deadlock `advise`, Round 3+ `review`, consecutive identical failure streaks, `track_escalated`, and cumulative high-risk path changes (`REVIEW.md §2`), plus read-only worktree tamper persistence (`session_continuity: "cold"`) and Round 2 `## 全量变更面核查清单` cumulative diff checklists.
- **Intake PM UX, Modular Task Detail & Acceptance Skills**:
  - Added kiln-hearth SVG thinking/status animations, compact capsule stage readout, automatic `BRIEF.md` persistence on intake PM confirmation (eliminating manual entry fallback), and `verify-kiln` isolated real-entrypoint acceptance verification skill.
  - Split `DetailView.tsx` into modular `components/detail/*` sections with isolated flow-rail and ledger fold styles plus ledger isolation unit tests.
- **Regression & Quality Coverage**:
  - Added `S1–S7` integration suites (`stage-session-continuity.test.ts`), detail-ledger isolation tests, and expanded `review-eval` regression dataset (`R26–R40`), bringing non-socket unit/integration tests to **71 files / 613 tests** alongside **5 socket suites / 12 tests** and **17 desktop tests**.

---

## [0.0.8] - 2026-11-29

### Added

- **Relocatable Desktop CLI & Terminal Launchers**: Bundled `kiln-runtime/bin/{kiln,kl,kiln.cmd,kl.cmd}` wrappers and desktop PATH setup so packaged `Kiln.app` works reliably after moving to `/Applications`.
- **Track 6 Event-Driven Replanning (`B16–B18`) & Track 7 Engineering Guardrails (`E1–E3`)** (including `0.0.7` work):
  - `B16` dynamic `advisor` `workflow_patch` replanning, `B17` bounded `spawn_subtasks` with parent-branch integration barriers, and `B18` zero-token deterministic `docs_only` / `tests_only` fast-forwarding.
  - `E1` `test_first_lock` red-green test isolation, `E2` `dual_synthesis` multi-brain planning synthesis, and `E3` zero-token `<140ms` `CONTEXT_MAP.md` impact maps.
- **Vite+ & Electron Scheme E1 Runtime** (including `0.0.6` migration): Unified monorepo tooling on `Vite+ 1.8.0` (`Oxfmt`, `Oxlint`, `Vitest 5`) + `TypeScript 7.0.2` and migrated desktop packaging from Tauri v2 to Electron (`ELECTRON_RUN_AS_NODE=1` over bundled `kiln-runtime/`).

### Fixed

- **Execution Engine & Project Isolation**: Added ACP probe cache, Pi per-task session isolation, single-session stage locking, direct waiting-card discussion resume on the original task, and strict `wb_plan` / `store` project workspace locking.
- **UI & `host_op` Stability**: Added board optimistic-commit `mutationEpoch` guard against stale flash, compact waiting-card layout & alignment, `host_scoped` `staged_file_mode` (`+x` mode preservation), and gate error excerpt forwarding.
- **Workflow Quota Control**: Switched `.github/workflows/ci.yml` and `.github/workflows/release.yml` to manual `workflow_dispatch` triggers.

---

## [0.0.5] - 2026-11-24

### Added

- **`CompositeBackend` & 17-Role Roster Lineup**: Added standard ACP core (`agy`, `gemini`, `opencode`, `claude-agent-acp`, `codex-acp`, custom `--acp`) and direct native adapters (`codex app-server`, `pi --mode rpc`, `claude stream-json`) alongside PM on-demand role assignment and fallback chains.
- **Orchestration Tracks 1–5 (`B1–B15`)**:
  - **Track 1**: 4-layer prefix-stable `HANDOFF.md`, `WarmSessionPool`, and cache-TTL affinity scheduling.
  - **Track 2**: Economical recon (`researcher`), `fast_fix` → `main_dev` escalation, and heterogeneous dual review.
  - **Track 3**: Managed multi-process `accept_entry` environments, observer proxy telemetry, and physical screenshot/magic-byte validation.
  - **Track 4**: Post-task `RETRO` attribution engine and bounded experience ledger (`MAX_ACTIVE_LEDGER_INJECT = 20`) with rollback-safe proposals.
  - **Track 5**: 5-field orthogonal `RunUsage` V2 & net cache savings, per-task and daily/monthly USD caps, GitHub Issue/PR bridge, **Witness** stall watchdog, **Refinery** serial merge queue, project script runner with port detection, and structured review checklists.

---

## [0.0.4] - 2026-11-22

### Added

- **Composable Workflow Blueprints**: Added `quick`, `host_op` (two-phase single-approval staging), `standard_dev`, `full_delivery`, and `custom` workflows with 7 protocol safety invariants.
- **Advisor Authority Guardrails & Native TUI Handoff**: Added `plan` stage (`PLAN.md`), read-only `advisor` escalation with worktree tamper checks, and 1-click local `Open Native TUI` launchers (`codex resume`, `pi --session`, `claude --resume`, `opencode --session`).

---

## [0.0.3] - 2026-11-22

### Added

- **Fail-Closed Dual-Port Remote Access**: Separated local loopback `:4310` from optional `:4311` remote PWA (`HttpOnly` `kiln_session`, `#pair=` QR onboarding, instant SSE revocation, AC-only standby wake-lock, and Bark / ntfy / Webhook P0/P1 push).

---

## [0.0.2] - 2026-11-21

### Added

- **Windows Support & Cross-Platform Parity**: Added Windows Named Pipe IPC, `taskkill /PID <pid> /T /F` process-tree termination, `SetThreadExecutionState` power management, user-level `HKCU\...\Run` opt-in service support, and `scripts/install.ps1`.

---

## [0.0.1] - 2026-11-20

### Added

- **Initial Pre-Release**: Zero-native SQLite dual adapter (`bun:sqlite` / `node:sqlite`), `kiln __mcp` embedded stdio MCP server, 4-target standalone single-binary CLI (`darwin-arm64`, `darwin-x64`, `linux-x64`, `windows-x64.exe`), and desktop/mobile Kanban workbench.

---

[Unreleased]: https://github.com/zzf2333/Kiln/compare/v0.0.11...HEAD
[0.0.11]: https://github.com/zzf2333/Kiln/compare/v0.0.10...v0.0.11
[0.0.10]: https://github.com/zzf2333/Kiln/compare/v0.0.9...v0.0.10
[0.0.9]: https://github.com/zzf2333/Kiln/compare/v0.0.8...v0.0.9
[0.0.8]: https://github.com/zzf2333/Kiln/compare/v0.0.5...v0.0.8
[0.0.5]: https://github.com/zzf2333/Kiln/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/zzf2333/Kiln/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/zzf2333/Kiln/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/zzf2333/Kiln/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/zzf2333/Kiln/releases/tag/v0.0.1
