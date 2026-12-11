# Contributing to Kiln

Thank you for your interest in contributing to **Kiln**! We welcome bug reports, workflow ideas, adapter improvements, and pull requests.

> For open-ended questions, subscription setups, or design discussions, please start a thread in [GitHub Discussions](https://github.com/zzf2333/Kiln/discussions). For suspected security vulnerabilities, follow [SECURITY.md](SECURITY.md) privately instead of opening a public issue.

---

## Prerequisites

- **Node.js**: `>= 22.0.0` (uses built-in `node:sqlite`)
- **pnpm**: `>= 9.0.0` (repo sets `packageManager: pnpm@12.11.2`)
- **Git**: standard CLI with worktree support
- **Bun** (`>= 1.4`, optional): required only if running `pnpm build:binary` to compile standalone CLI binaries

## Local Development Setup

```sh
git clone https://github.com/zzf2333/Kiln.git
cd Kiln
pnpm install
pnpm build
```

Useful development entrypoints:

```sh
pnpm dev:web       # Run Vite web UI + local kilnd dev workflow
pnpm dev:desktop   # Build and launch Electron tray workbench in dev mode
pnpm test:watch    # Run Vitest in watch mode
```

Always isolate QA or manual daemon experiments with `--kiln-home /tmp/kiln-dev --port 4399` so your personal `~/.kiln` workspace and `:4310` instance remain untouched.

---

## Monorepo Architecture & Dependency Rules

Kiln enforces a strict one-way dependency DAG across packages:

```text
packages/protocol  ← Pure Zod schemas, workflow validation, pricing & @kiln/protocol/web (zero Node/I/O deps)
packages/kernel    ← kilnd daemon (state machine, store, gates, CompositeBackend, HTTP/SSE server)
packages/mcp       ← kiln-mcp stdio server (communicates with kilnd strictly via local IPC + KILN_RUN_TOKEN)
packages/cli       ← kiln / kl CLI (daemon lifecycle, space/draft/decide/remote/doctor/service/__mcp)
apps/web           ← React 19 + Tailwind CSS v4 + Radix UI (imports @kiln/protocol/web ONLY)
apps/desktop       ← Electron tray shell (Scheme E1: runs bundled kiln-runtime/ via ELECTRON_RUN_AS_NODE=1)
```

Key invariants every PR must preserve:

1. **`apps/web`** must **only** import from `packages/protocol` (`@kiln/protocol/web`)—never import Node modules or provider SDKs.
2. **Provider adapters & SDKs** live exclusively inside `packages/kernel/src/backend/` behind `ExecutionBackend` and opaque `sessionRef` handles.
3. **`packages/mcp`** (`kiln __mcp`) must never read or write `~/.kiln/` files or `index.sqlite` directly; all operations route over authenticated local IPC (`UDS 0600` / Windows Named Pipe) to `kilnd`.
4. **`~/.kiln/` YAML/Markdown files** are the single source of truth; `index.sqlite` must remain 100% rebuildable from disk via atomic writes (`tmp` + `rename`).
5. **High-risk paths**: Changes under `packages/kernel/src/{state,store,gate,backend,server}/`, `packages/mcp/`, `packages/cli/`, `apps/desktop/`, `scripts/install.*`, `scripts/build-binary.mjs`, or `.github/workflows/release.yml` receive extra scrutiny around concurrency, lease atomicity, rollback, and port/auth isolation.

---

## Verification Checklist Before Opening a PR

Run the full verification suite locally before submitting your pull request:

```sh
pnpm check         # Oxfmt format check + Oxlint (typeAware/typeCheck) + architecture & dead-code guards
pnpm build         # Build all workspace packages, route-split Web UI, and minified Electron runtime/
pnpm typecheck     # Workspace-wide TypeScript 7 typecheck
pnpm test          # Full unit/integration Vitest suite (164 files / 920 tests)
pnpm smoke         # Isolated real-daemon CLI/HTTP/fail-closed baseline smoke check
pnpm test:socket   # Real loopback UDS / dual-port / accept_entry smoke suite (5 files / 12 tests)
```

If you modify installers or packaging templates, also run:

```sh
sh -n scripts/install.sh && sh scripts/test-install.sh
ruby -c packaging/homebrew/Formula/kiln.rb && ruby -c packaging/homebrew/Casks/kiln-app.rb
```

---

## Pull Request & Commit Etiquette

- Keep PRs focused on a single feature, fix, or documentation improvement.
- Describe **motivation**, **observed behavior before/after**, and **exact commands you ran** in the PR template.
- Do not weaken existing assertions, delete failing tests, or fabricate unexecuted test results.
- By contributing, you agree that your contributions will be licensed under the [Apache-2.0 License](LICENSE).
