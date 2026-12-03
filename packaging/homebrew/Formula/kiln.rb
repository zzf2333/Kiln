# Homebrew Formula for the Kiln CLI (`zzf2333/homebrew-tap`).
#
# Pre-release setup:
#   1. Cut a `v<version>` GitHub Release with prebuilt zero-dependency binaries
#      (`kiln-v<version>-darwin-arm64`, `kiln-v<version>-darwin-x64`, `kiln-v<version>-linux-x64`)
#      and `SHA256SUMS`.
#   2. Replace the placeholder `sha256` values below with the real hashes from `SHA256SUMS`.
#   3. Sync this file into `zzf2333/homebrew-tap`.
class Kiln < Formula
  desc "Local-first autonomous developer workbench and kilnd CLI"
  homepage "https://github.com/zzf2333/Kiln"
  version "0.0.9"
  # SHA-256 digests matching v0.0.9 GitHub Release SHA256SUMS.
  license "Apache-2.0"

  on_macos do
    on_arm do
      url "https://github.com/zzf2333/Kiln/releases/download/v#{version}/kiln-v#{version}-darwin-arm64"
      sha256 "f6c1ccbe361b75fc7a2a6c858b17a0c4116cbfec22a149ea4b5a7227d6322220"
    end

    on_intel do
      url "https://github.com/zzf2333/Kiln/releases/download/v#{version}/kiln-v#{version}-darwin-x64"
      sha256 "144df8ddb702e5883dcd61ad073d159d3baef9c6b4b0d853c59467cfcc7e74b8"
    end
  end

  on_linux do
    on_intel do
      url "https://github.com/zzf2333/Kiln/releases/download/v#{version}/kiln-v#{version}-linux-x64"
      sha256 "46b22ded95c9de128c7af567e02bfbc53674527912bf9cd026e33b0c57e3c764"
    end
  end

  def install
    binary = Dir["kiln-v*"].first
    raise "Expected prebuilt kiln binary in download staging directory" if binary.nil?

    bin.install binary => "kiln"
    bin.install_symlink "kiln" => "kl"
  end

  def caveats
    <<~EOS
      Kiln is distributed as a self-contained single binary (no Node.js runtime required).
      Kiln does not install or enable any background startup service automatically.

      Quick start:
        kiln doctor
        kiln up

      Optional OS startup service (opt-in):
        kiln service install
    EOS
  end

  test do
    assert_match "Kiln CLI", shell_output("#{bin}/kiln --help")
    assert_match version.to_s, shell_output("#{bin}/kiln --version")
    assert_match "Kiln CLI", shell_output("#{bin}/kl --help")
  end
end
