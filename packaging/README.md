# Kiln Release & Packaging Checklist

This directory holds Homebrew distribution templates ([`Formula/kiln.rb`](homebrew/Formula/kiln.rb) and [`Casks/kiln-app.rb`](homebrew/Casks/kiln-app.rb)) that complement the standalone installers ([`scripts/install.sh`](../scripts/install.sh), [`scripts/install.ps1`](../scripts/install.ps1)), standalone binary compiler ([`scripts/build-binary.mjs`](../scripts/build-binary.mjs)), and 3-OS release workflow ([`.github/workflows/release.yml`](../.github/workflows/release.yml)).

> **Current repository state (`0.0.11`)**: Pre-release **`v0.0.11`** is published on GitHub Releases with 4-target standalone single-binary CLIs (`darwin-arm64`, `darwin-x64`, `linux-x64`, `windows-x64.exe` + `SHA256SUMS`), macOS `.dmg` bundles (`arm64` / `x64`, ad-hoc sealed), and the Windows x64 NSIS desktop installer (`Kiln-v0.0.11-windows-x64-setup.exe`), while **`0.1.0`** is reserved for the first signed & notarized public GA release. Kiln compiles standalone binaries via `bun build --compile` (with embedded Web UI assets and internal `kiln __mcp` stdio bridge) and ships an Electron desktop workbench reusing Electron's built-in Node runtime (`ELECTRON_RUN_AS_NODE=1`) over minified `kiln-runtime/{kiln-cli.mjs,kiln-mcp.mjs,bin/,public/}`.

## 1. Pre-Release Package Readiness

1. **Zero-dependency standalone binary (`scripts/build-binary.mjs`)**:
   - Uses runtime built-in SQLite (`bun:sqlite` in compiled binaries / `node:sqlite` in Node >= 22 dev/test builds) with zero native C++ addons.
   - Embeds compiled `packages/kernel/public/` assets (including `index.html`, JS/CSS bundles, icons, and `manifest.webmanifest`) directly inside the binary and serves them automatically when no disk `public/` directory is present.
   - Exposes hidden `kiln __mcp` in-process stdio MCP bridge invoked as `[process.execPath, "__mcp"]` in compiled mode.
   - Build locally:
     ```sh
     pnpm build
     pnpm build:binary -- --target host
     # Optional: cross-compile Windows x64 standalone CLI binary
     node scripts/build-binary.mjs --target windows-x64
     ```
2. **Electron Desktop Workbench (`apps/desktop/`)**:
   - `pnpm build` builds `apps/desktop/dist/main.js` and stages `apps/desktop/runtime/{kiln-cli.mjs,kiln-mcp.mjs,bin/,public/}` via `apps/desktop/scripts/stage-runtime.mjs`.
   - `electron-builder` packages `apps/desktop/runtime/` as `Contents/Resources/kiln-runtime` (macOS `.dmg`) or `resources/kiln-runtime` (Windows user-level NSIS `.exe` with `perMachine: false`).
   - `apps/desktop/runtime/`, `apps/desktop/release/`, and `release-artifacts/` are `.gitignore`d and must never be committed to Git.
3. **Version alignment**:
   - When bumping versions, update `version` consistently across `packages/protocol/package.json`, `packages/kernel/package.json`, `packages/mcp/package.json`, `packages/cli/package.json`, `apps/web/package.json`, `apps/desktop/package.json`, plus runtime version defaults `CLI_VERSION` (`packages/cli/src/commands.ts`), `KERNEL_VERSION` (`packages/kernel/src/index.ts`), `DEFAULT_SERVER_VERSION` (`packages/kernel/src/server/daemon.ts`), `packages/kernel/src/server/http-api.ts`, and `packages/mcp/src/server.ts`, and update `packaging/homebrew/Formula/kiln.rb` / `packaging/homebrew/Casks/kiln-app.rb`.

## 2. Repository Secrets & Signing Credentials

Configure the following GitHub Actions secrets before expecting signed public desktop releases:

| Secret                                          | Required For                                                           | Notes                                                                                                                        |
| :---------------------------------------------- | :--------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| `APPLE_CERTIFICATE`                             | Signing `Kiln.app` & `.dmg` (`CSC_LINK`)                               | Base64-encoded Developer ID Application `.p12` certificate.                                                                  |
| `APPLE_CERTIFICATE_PASSWORD`                    | Unlocking signing certificate (`CSC_KEY_PASSWORD`)                     | Password for `APPLE_CERTIFICATE`.                                                                                            |
| `APPLE_ID` / `APPLE_TEAM_ID` / `APPLE_PASSWORD` | Apple notarization (`APPLE_APP_SPECIFIC_PASSWORD` in electron-builder) | Required so macOS Gatekeeper accepts `Kiln.app` without quarantine warnings.                                                 |
| Windows Authenticode certificate                | Signing `Kiln.exe` and NSIS setup `.exe`                               | Configure `win.signtoolOptions` / CSC credentials in `electron-builder` before public Windows SmartScreen-free distribution. |

## 3. Release Execution Flow

Both [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) and [`.github/workflows/release.yml`](../.github/workflows/release.yml) use `workflow_dispatch` only (never auto-triggered on `push` or tags, preserving GitHub Actions quota):

1. **Option A — Local cross-build & `gh release create` (recommended)**:
   - Update version manifests, commit locally, and create or move the annotated tag `vX.Y.Z` (pushed after updated `workflow_dispatch` workflows are already on `main`).
   - Build standalone CLI binaries for all 4 targets (`darwin-arm64`, `darwin-x64`, `linux-x64`, `windows-x64.exe`) and macOS `.dmg` bundles (`arm64` / `x64`), verify host binary + `SHA256SUMS`, backfill `packaging/homebrew/Formula/kiln.rb` and `packaging/homebrew/Casks/kiln-app.rb`, and publish with `gh release create vX.Y.Z ...`:
     ```sh
     pnpm build
     node scripts/build-binary.mjs --target all --version X.Y.Z --out-dir release-artifacts/bin
     CSC_IDENTITY_AUTO_DISCOVERY=false pnpm --filter @kiln/desktop exec electron-builder --mac dmg --arm64
     CSC_IDENTITY_AUTO_DISCOVERY=false pnpm --filter @kiln/desktop exec electron-builder --mac dmg --x64
     ```
2. **Option B — Manual cloud workflow (`workflow_dispatch`)**:
   - Trigger `.github/workflows/release.yml` manually via `workflow_dispatch`:
     - `dry_run: true`: validates workspace version parity, `pnpm check`, `pnpm build`, `pnpm typecheck`, `pnpm test`, `pnpm test:socket`, `scripts/test-install.sh`, 3-OS standalone binary builds + native smoke tests, macOS + Windows Electron bundles, and `SHA256SUMS` without publishing a GitHub Release.
     - `dry_run: false`: runs the full matrix and publishes the GitHub Release for `v<version>` (`target_commitish` = dispatched commit SHA).
3. **Backfill Homebrew Tap (`zzf2333/homebrew-tap`)**:
   - Copy the real `sha256` digests for `kiln-v<ver>-darwin-arm64`, `kiln-v<ver>-darwin-x64`, and `kiln-v<ver>-linux-x64` from `SHA256SUMS` into `packaging/homebrew/Formula/kiln.rb`.
   - Backfill the real `sha256` digests for `Kiln-v<ver>-darwin-arm64.dmg` and `Kiln-v<ver>-darwin-x64.dmg` into `packaging/homebrew/Casks/kiln-app.rb` (re-hash after Developer ID notarization if re-signed later).
   - Sync both files into `zzf2333/homebrew-tap` and run `brew audit --strict` + `brew test` on macOS.

## 4. Local Template Validation

```sh
sh -n scripts/install.sh
sh scripts/test-install.sh
ruby -c packaging/homebrew/Formula/kiln.rb
ruby -c packaging/homebrew/Casks/kiln-app.rb
```

## 5. Installation Safety Guarantees

- `scripts/install.sh`, `scripts/install.ps1`, `packaging/homebrew/Formula/kiln.rb`, and `packaging/homebrew/Casks/kiln-app.rb` **never** create `~/Library/LaunchAgents`, `~/.config/systemd` units, Windows `HKCU\...\Run` startup entries, `crontab` entries, or silently modify `~/.zshrc` / `~/.bashrc` / PowerShell `$PROFILE`.
- Background daemon startup at login remains strictly opt-in via `kiln service install`, and requires zero UAC / administrator privileges on Windows.
