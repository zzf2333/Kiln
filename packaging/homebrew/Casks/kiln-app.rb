# Homebrew Cask template for the Kiln macOS menu bar app (`zzf2333/homebrew-tap`).
#
# Pre-release setup:
#   1. Build, Developer ID sign, and notarize `Kiln.app` (`apps/desktop`) on macOS.
#   2. Upload the notarized `.dmg` artifact to the corresponding `v<version>` GitHub Release.
#   3. Replace the placeholder `sha256` (and `url` if artifact naming changes)
#      with the real checksum before syncing to `zzf2333/homebrew-tap`.
cask "kiln-app" do
  arch arm: "arm64", intel: "x64"

  version "0.0.9"
  # SHA-256 digests matching v0.0.9 GitHub Release DMGs (unsigned pre-release; re-hash after Developer ID notarization).
  sha256 arm:   "f557300f1a33e4d6f5d68cf205d32e428664734a239207305a521c61cfef78ee",
         intel: "6a62bb5ed0118bf3dd2c2998ab6d68b034e2e8a5268daf77ff5d59cdbc3d3c40"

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
