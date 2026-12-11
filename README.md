<div align="center">
  <img src="assets/logo-mark.png" alt="Kiln Logo" width="96" />
  <h1>Kiln</h1>
  <p><strong>Agents are fuel; the workflow is the engine.</strong></p>
  <p>Local-first, multi-agent, multi-subscription workflow orchestration and autonomous Kanban workbench</p>
  <p>
    <a href="https://github.com/zzf2333/Kiln/releases/latest"><img src="https://img.shields.io/badge/release-v0.0.11-C86D3B?style=flat-square" alt="Latest Release v0.0.11" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-2E7D6B?style=flat-square" alt="Apache-2.0 License" /></a>
    <a href="#installation"><img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-2F353D?style=flat-square" alt="Platforms" /></a>
    <a href="#1-open-multi-cli-adapters--17-role-roster-lineup"><img src="https://img.shields.io/badge/protocols-ACP%20%2B%20MCP-2F353D?style=flat-square" alt="ACP + MCP" /></a>
    <a href="#4-build-from-source"><img src="https://img.shields.io/badge/node-%3E%3D22-2F353D?style=flat-square" alt="Node >= 22" /></a>
  </p>
  <p>
    <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> ·
    <a href="#why-kiln">Why Kiln</a> ·
    <a href="#interface-showcase">Showcase</a> ·
    <a href="#installation">Installation</a> ·
    <a href="#quick-start--daily-workflow">Quick Start</a> ·
    <a href="#repository-structure--local-safety">Architecture</a> ·
    <a href="CHANGELOG.md">Changelog</a> ·
    <a href="CONTRIBUTING.md">Contributing</a>
  </p>
</div>

---

> Wire the AI CLIs and model subscriptions you already pay for into a single deterministic pipeline—Kiln runs the board, verifies outputs against real gates in the background, and only interrupts you for scoping, approvals, and real acceptance.

---

## Why Kiln?

Most AI coding tools trap you inside a "one conversation window, one manually picked agent + model" loop. If you hold subscriptions across Codex, Claude, Gemini, Pi, OpenCode, or Antigravity (`agy`), each tool shines at a different step—Kiln orchestrates them together:

| Dimension                        | Single-Session AI Terminals                                                       | **Kiln**                                                                                                                                                                                                                                                                                                                              |
| :------------------------------- | :-------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Core Metaphor**                | **Multi-tab chat console**: you babysit one thread and repeat rules on every task | **Multi-agent, multi-subscription delivery workbench**: confirm the goal once and let the Kanban kernel drive stages to delivery                                                                                                                                                                                                      |
| **Subscription Utilization**     | Subscriptions sit in separate windows; hitting a rate limit stalls your flow      | **17-role Roster Lineup + PM assignment**: match specialists to stages (recon, architecture, main dev, fast fix, heterogeneous review, acceptance, retro) with automatic fallback chains on `429`                                                                                                                                     |
| **Workflow Rigor**               | Relies on prompts and manual vigilance                                            | **Deterministic kernel + hard gates**: single-transaction stage leases, scope checks, frozen-test tampering escalation, `accept_cmd` re-runs, and advisor authority guardrails                                                                                                                                                        |
| **Anti-Drift & Cost Efficiency** | Long threads re-ingest full context and burn tokens on repeated rework            | **4-layer prefix-stable caching + two-tier stage continuity**: per-stage warm pool + native disk resume (`implement`, `verify`, `plan↔advise`, Round 2 `review` with full diff checklist), cheap recon + `fast_fix` escalation, and strict cold isolation on `accept`, `research`, `test_first_lock`, and high-risk/Round 3+ `review` |
| **Runtime Coupling**             | Locked to one vendor wrapper or external daemon                                   | **Open `CompositeBackend`**: built-in standard ACP core + direct adapters for `codex app-server`, `pi --mode rpc`, and `claude stream-json`                                                                                                                                                                                           |

---

## How Kiln Works

![Kiln Autonomous Multi-Agent Workflow Pipeline](assets/diagrams/workflow-en.png)

---

## Interface Showcase

|                                                     V7 Kanban Board (Dark Theme)                                                     |                                               2D Kinetic Flow & Subtask Wave Ledger                                               |
| :----------------------------------------------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------------------------: |
|                               ![Kiln V7 Kanban Board in Dark Theme](assets/screenshots/board-dark.png)                               |                           ![Kiln 2D Kinetic Flow Task Detail View](assets/screenshots/detail-dark.png)                            |
| **4-Column Autonomous Board**: Waiting, Active (with isolated `paused`), External, and Done with parent rollup & `DoneCardDigestRow` | **2D SVG Kinetic Flow + V7 Ledger**: Embedded serial/parallel slice waves, advisor bypass, hard gates, and 1-click **Native TUI** |

|                                        Unified Workflow Canvas & Slice Review Policy                                         |                                  V7 5-Field Billing, Cache Savings & USD Caps (Light Theme)                                   |
| :--------------------------------------------------------------------------------------------------------------------------: | :---------------------------------------------------------------------------------------------------------------------------: |
|                             ![Kiln Unified Workflow Canvas](assets/screenshots/lineup-dark.png)                              |                  ![Kiln Usage and Cache Efficiency View in Light Theme](assets/screenshots/usage-light.png)                   |
| **3-Tier Quick Fill + Guardrails**: 2D stage canvas, opt-in token cap switch, `final_only` default slice review, & fallbacks | **Transparent Cost Telemetry**: Tracks `uncached / cache_read / cache_write / output`, net savings, USD budgets, & warm reuse |

---

## Key Features & Capabilities

### 1. Open Multi-CLI Adapters & 17-Role Roster Lineup

- **`CompositeBackend` Adapter Matrix**: Supports 4 built-in adapters—standard ACP (`agy acp`, `gemini --experimental-acp`, `opencode acp`, `claude-agent-acp`, `codex-acp`, and custom `--acp` binaries) alongside direct native adapters (`codex app-server`, `pi --mode rpc`, `claude stream-json`)—with cross-backend headless isolation, read-only permission downscoping, and kernel worktree tamper guards.
- **Single Roster Pool + PM On-Demand Assignment**: Ships with **17 built-in roles** (9 core: `pm`, `researcher`, `architect`, `advisor`, `main_dev`, `fast_fix`, `reviewer`, `verifier`, `retro`; 4 specialists: `frontend_ui`, `debugger`, `ops_sec`, `doc_writer`; 4 kernel helpers: `tester`, `deliverer`, `triage`, `resolver`; plus custom roles). `pm` reads only enabled roles, inspects live cooldowns, picks the right subset with a clear rationale, and lets you confirm in one glance.

### 2. Prompt-Cache Maximization & Cognitive Tiering

- **4-Layer Prefix-Stable `HANDOFF.md`**: Orders sections strictly from least volatile to most volatile (static rules/templates → space ledger → frozen contract & `BRIEF`/`PLAN` → dynamic run tail) with per-stage progressive projection to limit context rot.
- **Two-Tier Stage Session Continuity (`WarmSessionPool` + Native Disk Resume)**: Isolates sessions per `(taskId, stageSlot)` (`implement`, `verify`, `plan↔advise`, and Round 2 `review` with a full cumulative diff checklist), preserving warm sessions across `/pause` and `/decide(resume)` (`300s` TTL, up to `6` idle slots, `< 10` consecutive reuses, `< 60%` context watermark) and falling back across daemon restarts to native disk resume (`Codex thread/resume` with cumulative-delta calibration, `Pi --session`, `Claude --resume`, `ACP session/resume|load`) before clean cold rotation. `accept` (`verifier`), `research`, `triage`, `implement(test_first_lock)`, high-risk/Round 3+ `review`, and deadlock `advise` always run cold.
- **Cognitive Tiering & Heterogeneous Review**: Uses economical recon (`researcher`) before planning (`advisor`/`architect`), starts well-planned implementations on `fast_fix` with automatic escalation to `main_dev`, and avoids the same model family used for `implement` / `plan` during `review`.

### 3. Deterministic Kernel, Real Acceptance & Unattended Resilience

- **Composable Blueprints & Four Workspace Modes**: Built-in `quick`, `host_op`, `standard_dev`, and `full_delivery` presets plus `custom` blueprints across `git_worktree` (APFS copy-on-write), `host_scoped` (two-phase `staged/` with single human approval, SHA-256 verification & rollback), `scratch_dir`, and `external_only`.
- **Managed `accept_entry` Environments & Visual Evidence Gates**: Spawns isolated single/multi-process test environments inside the worktree with dynamic ports, transparent observer proxies, and magic-byte/screenshot evidence validation—without bundling a browser driver inside Kiln.
- **Anti-Drift Task Details & Implicit Checkpoints**: Every step displays an `Input → Alignment Summary → Output` timeline, 4 deterministic gate lights, `Agent · Session` badges, and a local one-click **`Open Native TUI`** launcher (`codex resume`, `pi --session`, `claude --resume`, `opencode --session`). Write stages automatically record hidden Git refs (`refs/kiln/checkpoints/...`) for one-click rollback.
- **Advisor Sovereignty, Slice Review Policy & Unattended Resilience**: Routes technical blockers and agent questions to `advisor` first (reserving human interrupts for the 5 Human-Only Redlines) with bounded `contract_amendment` support; mid-flight sliced tasks default to **`final_only`** unified review (configurable in Workflow between `final_only`, `tiered_dedup`, and `every_slice`) with fail-closed Git-verified parent review deduplication and automatic parent integration self-heal. Includes a **Witness** stall watchdog, **Refinery** serial merge queue, streaming project script drawer (`setup`/`dev`/`test`/`lint`/`deliver`), one-click GitHub Issue import + PR feedback loops, and bounded **RETRO** learning (`MAX_ACTIVE_LEDGER_INJECT = 20`).

### 4. 5-Field Orthogonal Billing, USD Budget Circuit Breakers & Honest Quotas

- **Orthogonal `RunUsage` V2**: Separately accounts for `uncachedInputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, and `reasoningTokens`, computing **net cache savings after write premiums**. Live context-window meters (`usage_update`) stay strictly isolated from billing tables.
- **Zero-Config Pricing Sync, Opt-In Token Caps & USD Limits**: Automatically syncs 5-field rates and context limits from `~/.pi/agent/models.json`, `models.dev`, `LiteLLM`, and OpenRouter; leaves per-card/subtask token soft caps **off by default** (opt-in switch in Workflow & Settings with capped dynamic resume headroom) while supporting per-task and daily/monthly USD soft warnings & hard pauses; displays official quota bars only where providers natively expose them (`codex`) and local usage elsewhere without fabricating progress bars.

### 5. Local-First Multi-Surface Delivery, Native Alerts & Tunnel-Agnostic Remote Access

- **Electron Desktop · Standalone CLI · Responsive PWA**: One `kilnd` daemon powers an **Electron tray app** (destroys `BrowserWindow` on close to free renderer RAM, fires native OS notifications with click-to-task deep links `/#task=<id>` when unfocused, freezes background CSS animations when hidden/unfocused, and bundles minified E1 runtimes; `Cmd/Ctrl+Shift+K` quick toggle, `Cmd+R` reload), a zero-dependency single-binary CLI, and a Graphite + Kiln Copper light/dark Web workbench (`React.lazy` route-split UI, live `(N 待决) Kiln` tab badges, and `<= 820px` mobile PWA).
- **Fail-Closed Dual-Port Remote Access**: Local `127.0.0.1:4310` validates loopback `Host`/`Origin` and rejects reverse-proxy headers (`403 remote_port_required`); remote `127.0.0.1:4311` is off by default and enforces `HttpOnly` `kiln_session` cookies even on loopback (`tailscale serve`, Cloudflare Tunnel, or HTTPS reverse proxies), with `#pair=` QR onboarding, instant SSE revocation, Bark/ntfy/Webhook P0/P1 push, and AC-only sleep prevention.

---

## Installation

> **Release Status**: **`v0.0.11`** on [GitHub Releases](https://github.com/zzf2333/Kiln/releases/latest) delivers the V7 2D kinetic flow & precision ledger UI, advisor sovereignty (5 Human-Only Redlines) with bounded `contract_amendment`, cross-backend headless isolation (`codex_app_server`, `acp`, `pi_rpc`, `claude_direct`), configurable slice review policies (default `final_only`) with parent review deduplication & integration self-heal, opt-in card token caps, native Desktop/Web background approval notifications, true in-place Soft Steer, and Tier 2 runtime/UI performance optimizations—alongside standalone CLI binaries (`darwin-arm64`, `darwin-x64`, `linux-x64`, `windows-x64.exe` + `SHA256SUMS`) and macOS `.dmg` desktop bundles. The Windows NSIS `.exe` desktop installer (built via `.github/workflows/release.yml` Windows runner) and Apple/Windows code-signed **`0.1.0`** GA follow once signing credentials are configured.

### 1. Electron Desktop App (macOS `.dmg` / Windows NSIS `.exe`, Zero Prerequisites)

Download the platform desktop installer from GitHub Releases. Using Electron Scheme E1 (`ELECTRON_RUN_AS_NODE=1`), it runs the bundled `kiln-runtime/{kiln-cli.mjs,kiln-mcp.mjs,public/}` via Electron's built-in Node—no Node.js or Bun installation required, with a tray action to install `kiln` / `kl` terminal wrappers:

- **macOS**: `Kiln-v<ver>-darwin-arm64.dmg` / `Kiln-v<ver>-darwin-x64.dmg` (pre-release `.dmg` builds are ad-hoc sealed and not yet Apple Developer ID notarized; after copying `Kiln.app` to `/Applications`, run `xattr -cr /Applications/Kiln.app` or allow it in **System Settings → Privacy & Security** on first launch)
- **Windows x64**: `Kiln-v<ver>-windows-x64-setup.exe` (current-user NSIS installer, zero UAC; generated by the `.github/workflows/release.yml` Windows runner workflow)

### 2. Zero-Dependency Standalone CLI Scripts

- **macOS / Linux**: Verifies `SHA256SUMS` from GitHub Releases and installs `kiln` + `kl` into `~/.local/bin` (never modifies shell profiles or auto-start entries):
  ```sh
  curl -fsSL https://raw.githubusercontent.com/zzf2333/Kiln/main/scripts/install.sh | sh
  # Preview planned URLs and checksums without writing files:
  curl -fsSL https://raw.githubusercontent.com/zzf2333/Kiln/main/scripts/install.sh | sh -s -- --dry-run
  ```
- **Windows x64 (PowerShell, no UAC)**: Installs `kiln.exe` and `kl.cmd` into `%LOCALAPPDATA%\Kiln\bin`:
  ```powershell
  irm https://raw.githubusercontent.com/zzf2333/Kiln/main/scripts/install.ps1 | iex
  ```

### 3. Homebrew Tap (macOS / Linux)

> Activated once templates in [`packaging/homebrew/`](packaging/homebrew/Formula/kiln.rb) are synced into `zzf2333/homebrew-tap` alongside a formal public release tag (`--no-quarantine` is required until the notarized `.dmg` is published).

```sh
brew install zzf2333/tap/kiln                             # Standalone CLI binary (kiln / kl)
brew install --cask --no-quarantine zzf2333/tap/kiln-app  # macOS menu bar app
```

### 4. Build from Source

> Requirements: `Node >= 22.0.0`, `pnpm >= 9.0.0` (add `Bun >= 1.4` only if compiling standalone CLI binaries).

```sh
pnpm install       # Install monorepo dependencies (zero C++ native builds)
pnpm check         # Oxfmt format check + Oxlint (typeAware/typeCheck) + architecture & dead-code guards
pnpm build         # Build all packages, route-split Web UI, and minified Electron runtime/
pnpm typecheck     # Workspace-wide TypeScript 7 type checking
pnpm test          # Run 164 unit/integration test suites (920 tests)
pnpm smoke         # Run isolated real-daemon CLI/HTTP/fail-closed baseline smoke check
pnpm test:socket   # Run 5 real UDS / dual-port / accept_entry smoke suites (12 tests)
```

Optional packaging & template validation:

```sh
pnpm build:binary -- --target host                                        # Compile host standalone CLI binary
pnpm --filter @kiln/desktop dev                                           # Launch local Electron desktop dev build
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm --filter @kiln/desktop pack:mac    # Package unsigned macOS .dmg (run pnpm build first)
pnpm --filter @kiln/desktop pack:win                                      # Package Windows user-level NSIS .exe
sh -n scripts/install.sh && sh scripts/test-install.sh                    # Validate POSIX installer checks
ruby -c packaging/homebrew/Formula/kiln.rb && ruby -c packaging/homebrew/Casks/kiln-app.rb
```

---

## Quick Start & Daily Workflow

### Up and Running in 5 Minutes

1. **Start Kiln**: Launch `Kiln.app` (`Cmd/Ctrl+Shift+K` toggles the window from the tray), or run in your terminal:
   ```sh
   kiln doctor       # Verify Node, Git, APFS clone support, kilnd, and local CLI/ACP providers
   kiln up           # Start local kilnd daemon (127.0.0.1:4310)
   kiln space add .  # Auto-detect the current Git repo, scripts, and accept command
   kiln open         # Open the Web workbench in your default browser
   ```
2. **Configure Providers & Lineup**:
   - Visit **Settings → Providers** to inspect auto-detected CLIs (`codex`, `pi`, `agy`, `claude`, `gemini`, `opencode`) and add custom models or env overrides;
   - Visit **Lineup** to assign primary + `[1 → 2 → 3]` fallback subscriptions per role.
3. **Create a Task & Let the Board Run**:
   - Press `N` in the UI to open **New Task**, paste error screenshots, or import a **GitHub Issue** in one click; `pm` explores read-only first, narrows edge cases, assigns the best roles from the roster with a rationale, or splits into dependency-linked cards;
   - Once started, track progress across the 4-column **Board** and inspect `BRIEF.md`, `PLAN.md`, step-by-step `Input → Summary → Output`, gate lights, checkpoint rollbacks, and **`Open Native TUI`** in task details.
4. **Control Remotely from Mobile**:
   ```sh
   kiln remote enable --keep-awake-ac --public-url https://your-tailnet.ts.net
   tailscale serve --bg http://127.0.0.1:4311
   kiln remote pair   # Generates a one-time pairing code & #pair= link for mobile PWA
   ```

### CLI Command Reference (`kiln` / `kl`)

| Command                                                                                                                                 | Description                                                                                                  |
| :-------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------- |
| `kiln up [--port <port>] [--host <host>] [--foreground] [--kiln-home <dir>]`                                                            | Idempotently start the `kilnd` daemon                                                                        |
| `kiln down [--kiln-home <dir>]`                                                                                                         | Gracefully stop the managed `kilnd` daemon via local IPC `POST /rpc/shutdown`                                |
| `kiln open [--port <port>] [--host <host>]`                                                                                             | Open the Kiln Web workbench in your default browser                                                          |
| `kiln run "<prompt>" [--space <id>] [--autonomy <copilot\|cruise\|overnight>]`                                                          | Zero-step Express task launch directly from the terminal                                                     |
| `kiln dispatch <spec.yaml\|json>` / `kiln watch <task-id...>`                                                                           | Submit a batch DAG of tasks atomically or watch tasks to completion (exits `0/2/1`)                          |
| `kiln status [--port <port>] [--host <host>] [--json]`                                                                                  | Print active tasks, pending decisions, drafts, and usage snapshot                                            |
| `kiln draft "<idea>" [--space <id>] [--priority <P0\|P1\|P2\|P3>] [--track <L1\|L2>] [--mode <git_worktree\|host_scoped\|scratch_dir>]` | Quickly drop a draft task card from the terminal                                                             |
| `kiln decide [task-id] [--option <id>] [--decision <id>] [--rationale <text>] [--apply-ledger]`                                         | List or submit pending human decisions                                                                       |
| `kiln diagnose [task-id] [--json]`                                                                                                      | Read-only telemetry & survival diagnostics across runs and isolation modes                                   |
| `kiln rm <task-id> [--purge-usage] [--json]`                                                                                            | Delete a non-running task (preserves billing usage by default unless `--purge-usage`)                        |
| `kiln space <list\|add [path]\|rm <id>> [...]`                                                                                          | List, auto-detect & register, or remove project spaces                                                       |
| `kiln remote <status\|enable\|disable\|pair\|devices\|revoke\|tailscale> [...]`                                                         | Manage the `:4311` remote port, pairing tokens, devices, and revocation                                      |
| `kiln doctor [--json]`                                                                                                                  | Inspect runtime, Git/APFS, discovered Agents, and daemon/service health                                      |
| `kiln service <install\|uninstall\|status>`                                                                                             | Explicitly install or remove user-level OS login service (`LaunchAgent` / `systemd --user` / `HKCU\...\Run`) |
| `kiln uninstall [--purge-data]`                                                                                                         | Stop `kilnd`, remove OS startup entry, inspect worktrees (keeps `~/.kiln` unless `--purge-data`)             |
| `kiln -h, --help` / `kiln -v, --version`                                                                                                | Show CLI help or version (`0.0.11`)                                                                          |

> Note: Every `kiln` subcommand also accepts `--kiln-home <dir>` (either trailing or leading as `kiln --kiln-home <dir> <command>`) to isolate data directories safely across concurrent instances.

---

## Repository Structure & Local Safety

![Kiln One-Core Multi-Surface Architecture](assets/diagrams/architecture-en.png)

| Path                                                  | Description                                                                                                                                                                                                                                        |
| :---------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/protocol`](packages/protocol/package.json) | **Pure Data Contracts**: End-to-end Zod schemas, 17-role roster definitions, composable blueprints, 5-field pricing, and `@kiln/protocol/web`                                                                                                      |
| [`packages/kernel`](packages/kernel/package.json)     | **`kilnd` Daemon Core**: State machine, TTL-affinity scheduler, verification gates & `accept_entry`, dual built-in SQLite adapter, `CompositeBackend`, dual-port Hono HTTP/SSE, `RETRO` / budget / Witness / Refinery / GitHub bridge & `open-tui` |
| [`packages/mcp`](packages/mcp/package.json)           | **`kiln-mcp` Tool Server**: Role-restricted 7-tool `stdio` MCP server (`kiln __mcp` in compiled CLI / `kiln-mcp.mjs` in Electron)                                                                                                                  |
| [`packages/cli`](packages/cli/package.json)           | **`kiln` / `kl` CLI**: Daemon lifecycle, space/draft/decision/remote workflows, diagnostics, and opt-in OS services                                                                                                                                |
| [`apps/web`](apps/web/package.json)                   | **Web & PWA Workbench**: React 19 + Tailwind CSS v4 + Radix UI across 10 views and `<= 820px` mobile layouts, built to `packages/kernel/public/`                                                                                                   |
| [`apps/desktop`](apps/desktop/README.md)              | **Electron Desktop Shell**: Tray residency, on-demand `BrowserWindow` lifecycle, Scheme E1 built-in Node runtime, and `electron-builder` packaging                                                                                                 |
| [`scripts/`](scripts/install.sh)                      | **Installers & Probes**: [`build-binary.mjs`](scripts/build-binary.mjs), POSIX [`install.sh`](scripts/install.sh), Windows [`install.ps1`](scripts/install.ps1), and verification probes                                                           |
| [`packaging/`](packaging/README.md)                   | **Release Templates**: Homebrew Formula/Cask templates and release checklist                                                                                                                                                                       |
| [`.github/workflows/`](.github/workflows/ci.yml)      | **3-OS Automation**: Linux / macOS / Windows CI (including `pnpm lint` & `pnpm fmt:check`) and Release workflows                                                                                                                                   |

**Local Safety Guarantees**: `~/.kiln/` files are the single source of truth (`index.sqlite` can be rebuilt cleanly from disk); installers never silently alter shell profiles or register startup items; `host_scoped` changes use two-phase staging with SHA-256 rollback protection; `:4311` remote access never exempts loopback connections from session auth.

---

## Community, Security & Contributing

- **Changelog**: See [CHANGELOG.md](CHANGELOG.md) for versioned highlights from `v0.0.1` through `v0.0.11` and `Unreleased` `main` work.
- **Contributing**: Read [CONTRIBUTING.md](CONTRIBUTING.md) for workspace dependency boundaries, dev setup, and verification commands before opening a PR.
- **Discussions & Support**: Share workflows, feature ideas, or questions in [GitHub Discussions](https://github.com/zzf2333/Kiln/discussions).
- **Security**: Please report suspected vulnerabilities privately via [SECURITY.md](SECURITY.md) rather than opening a public issue.
- **Code of Conduct**: Participation is governed by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

---

## License

[Apache-2.0](LICENSE)
