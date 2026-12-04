# Sourced by build.sh and deploy.sh: makes sure the Agave 4.x Solana CLI is the
# one on PATH.
#
# Devnet only accepts new programs as SBPFv3 in the ELF format that platform-tools
# v1.5x emit, and only a 4.x `cargo-build-sbf` (default `--arch v3`) builds it and
# a 4.x `solana` verifies and uploads it. The 3.1.x CLI cannot do either.
#
# Uses the active `solana` if it is 4.x, otherwise the newest 4.x release that
# `agave-install` has unpacked under ~/.local/share/solana/install/releases.

solana_major() {
  solana --version 2>/dev/null | sed -n 's/^solana-cli \([0-9][0-9]*\)\..*/\1/p'
}

use_agave_4() {
  if [ "$(solana_major)" -ge 4 ] 2>/dev/null; then
    return 0
  fi
  local release
  release="$(ls -d "$HOME"/.local/share/solana/install/releases/4.*/solana-release/bin 2>/dev/null | sort -V | tail -1)"
  if [ -z "$release" ] || [ ! -x "$release/solana" ]; then
    echo "error: an Agave 4.x Solana CLI is needed (found: $(solana --version 2>&1 | head -1))." >&2
    echo "Install it with: agave-install init 4.4.2" >&2
    exit 1
  fi
  export PATH="$release:$PATH"
}
