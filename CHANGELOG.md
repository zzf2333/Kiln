# Changelog

All notable changes to Kiln are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases adhere to semantic versioning (`0.0.x` pre-releases reserve `0.1.0` for the first signed & notarized public GA release).

---

## [Unreleased]

---

## [0.0.11] - 2026-12-04

### Changed

- **V1 `roles.yaml` Complete Removal & Roster/Workflow Convergence**:
  - Removed all V1 `roles.yaml` config files, upgrade/read/write branches, API fields (`role_overrides`), and `createDefaultRolesConfig`; runtime routing now resolves exclusively through `workflows.yaml` + `roster.yaml` without altering existing Web UI layouts.
- **SQLite Persistent Done Digest & Zero-Scan `/api/bootstrap`**:
  - Added `done_digest_json`, `last_agent`, and `last_model` columns (100% rebuildable from `card.yaml` / `GATE.yaml` / `accept/report.json` / `runs/*/meta.yaml`) to SQLite `tasks_index` (modularized across `sqlite-schema.ts`, `done-digest.ts`, `task-projection.ts`, and `rebuild-index.ts`), eliminating synchronous `fs.readdirSync` disk scans from `GET /api/bootstrap` and adding startup backfill.
- **Unified Task Commit Pipeline & `RunRuntimeTracker`**:
  - Extracted `commitTaskCardsBatch` (`task-commit.ts`) across `/api/drafts/:id/commit`, `commit-split`, `express`, and `dispatch`, and consolidated six parallel `runId`-indexed orchestrator maps into `RunRuntimeTracker` (`run-runtime-tracker.ts`).

### Added

- **True In-Place Same-Run Soft Steer & Default `Enter` Live Interrupt**:
  - Added `orchestrator-in-place-steer.ts` and the `inPlaceSteerWaiter` continuation handshake in `attachSessionConsumer`: interrupting a reusable persistent session keeps the exact same `runDir` (`001-implement`), `runId`, `KILN_RUN_TOKEN`, and active SQLite lease across `interruptTurn` → `probeSessionWithTimeout` → read-only worktree tamper check (`keepBaseline = true`) → `backend.send()`, while failing closed to cold rework (`interrupt_rework`) on non-reusable backends or tampered read-only runs.
  - Updated `DetailActiveRunStage` quick-steer input so plain `Enter` triggers `interrupt: true` (`即时切入`) and `Shift+Enter` queues `interrupt: false` (`发送纠偏`).
- **Overnight Cold Advisor Routing, `PR_DRAFT.md` Hold & Draft PR Creation**:
  - Routed expired `overnight` allowlisted waiting decisions (except `plan_need_decision`) to a cold read-only `advisor` pass (`trigger: "overnight_timeout"`, falling back to conservative auto-adoption when unavailable or over budget).
  - Pre-wrote `tasks/<id>/PR_DRAFT.md` before `deliver_overnight_hold`, surfaced held `merge_main` tasks in `mergeQueue` (`state: "queued"`, `overnightHold: true`), and passed `--draft` to `gh pr create` for `overnight` tasks.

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
