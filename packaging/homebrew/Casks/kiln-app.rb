# Homebrew Cask template for the Kiln macOS menu bar app (`zzf2333/homebrew-tap`).
#
# Pre-release setup:
#   1. Build, Developer ID sign, and notarize `Kiln.app` (`apps/desktop`) on macOS.
#   2. Upload the notarized `.dmg` artifact to the corresponding `v<version>` GitHub Release.
#   3. Replace the placeholder `sha256` (and `url` if artifact naming changes)
#      with the real checksum before syncing to `zzf2333/homebrew-tap`.
cask "kiln-app" do
  arch arm: "arm64", intel: "x64"

  version "0.0.10"
  # SHA-256 digests matching v0.0.10 GitHub Release DMGs (unsigned pre-release; re-hash after Developer ID notarization).
  sha256 arm:   "6bcaa51af9f170ed103bc194b243c7f2ce1eee16b7bff997bcd060b735b1dc53",
         intel: "24adfc070788c97f4574f1c74791a51da23fec3dbd2deb6060d45ec7b7fe46f6"

  url "https://github.com/zzf2333/Kiln/releases/download/v#{version}/Kiln-v#{version}-darwin-#{arch}.dmg"
  name "Kiln"
  desc "Local-first autonomous developer workbench menu bar app"
  homepage "https://github.com/zzf2333/Kiln"

  depends_on macos: :ventura
  conflicts_with formula: "kiln"

  app "Kiln.app"
  binary "#{appdir}/Kiln.app/Contents/Resources/kiln-runtime/bin/kiln"
  binary "#{appdir}/Kiln.app/Contents/Resources/kiln-runtime/bin/kl"

  # Preserves ~/.kiln tasks, ledgers, and worktrees; use `kiln uninstall --purge-data` to remove user data.
  zap trash: [
    "~/Library/Application Support/Kiln",
    "~/Library/Logs/Kiln",
    "~/Library/Preferences/io.kiln.desktop.plist",
    "~/Library/Saved Application State/io.kiln.desktop.savedState",
  ]
end
