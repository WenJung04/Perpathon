#!/usr/bin/env bash
# Build the program inside WSL and mirror the outputs into ./target.
#
# The program is built as SBPFv3, the only format devnet accepts for new
# programs. That needs the Agave 4.x CLI: lib/agave.sh puts it on PATH, and the
# build stops if the .so is not v3 (ELF e_flags 3).
#
# `cargo build-sbf` is called directly instead of `anchor build`: anchor-cli
# 1.1.2 always passes `--tools-version v1.52` (the platform-tools of Solana
# 3.1), which cannot build v3, and a second `--tools-version` is an error. The
# IDL and types come from `anchor idl build`, which does not compile for SBF.
# Extra arguments pass through to `cargo build-sbf`.
#
# /mnt/c is mounted root-owned here, so llvm-objcopy (the last step of
# `anchor build`) cannot write target/deploy on it. Build into a target dir on
# the Linux filesystem instead, then copy the artifacts into ./target for
# Windows-side consumers (IDL, TS types).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# shellcheck source=lib/agave.sh
. "$ROOT/scripts/lib/agave.sh"
use_agave_4

export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/perpathon-target}"

# A fresh target dir makes the build generate a random program keypair, which
# changes the program ID. Seed it from the git-ignored backup first.
KEYPAIR="$CARGO_TARGET_DIR/deploy/perpathon-keypair.json"
BACKUP="$ROOT/.keys/perpathon-program-keypair.json"
if [ ! -f "$KEYPAIR" ] && [ -f "$BACKUP" ]; then
  mkdir -p "$CARGO_TARGET_DIR/deploy"
  cp "$BACKUP" "$KEYPAIR"
fi

# The program keypair must be the one for the program ID in `declare_id!`,
# or a deploy would put the program at an address the code does not expect.
# Checked before the build when the keypair exists, and after it in case
# the build had to generate one.
check_program_id() {
  local declared actual
  if ! command -v solana >/dev/null; then
    echo "error: the solana CLI is needed to check the program keypair" >&2
    exit 1
  fi
  declared="$(sed -n 's/^declare_id!("\([1-9A-HJ-NP-Za-km-z]*\)");$/\1/p' \
    "$ROOT/programs/perpathon/src/lib.rs")"
  actual="$(solana address -k "$KEYPAIR")"
  if [ -z "$declared" ] || [ "$declared" != "$actual" ]; then
    echo "error: $KEYPAIR is the keypair of $actual," >&2
    echo "but programs/perpathon/src/lib.rs declares '${declared}'." >&2
    echo "Restore .keys/perpathon-program-keypair.json into it, or fix declare_id!." >&2
    exit 1
  fi
}

if [ -f "$KEYPAIR" ]; then
  check_program_id
fi
cargo build-sbf --manifest-path programs/perpathon/Cargo.toml --arch v3 "$@"
mkdir -p "$CARGO_TARGET_DIR/idl" "$CARGO_TARGET_DIR/types"
anchor idl build -p perpathon   -o "$CARGO_TARGET_DIR/idl/perpathon.json"   -t "$CARGO_TARGET_DIR/types/perpathon.ts"
check_program_id

# ELF e_flags (offset 48) is the SBPF version: 3 for v3.
sbpf_version="$(od -An -tu4 -j48 -N4 "$CARGO_TARGET_DIR/deploy/perpathon.so" | tr -d ' ')"
if [ "$sbpf_version" != "3" ]; then
  echo "error: perpathon.so is SBPFv$sbpf_version, but devnet needs v3 (cargo-build-sbf: $(cargo-build-sbf --version | head -1))." >&2
  exit 1
fi

mkdir -p target/deploy target/idl target/types
cp "$CARGO_TARGET_DIR/deploy/perpathon.so" target/deploy/perpathon.so
cp "$CARGO_TARGET_DIR/deploy/perpathon-keypair.json" target/deploy/perpathon-keypair.json
cp "$CARGO_TARGET_DIR/idl/perpathon.json" target/idl/perpathon.json
cp "$CARGO_TARGET_DIR/types/perpathon.ts" target/types/perpathon.ts

# The browser-safe client (`@perpathon/client`, used by the web app and the scripts) carries its own copy
# of the IDL and the types, committed, so that nothing reads the git-ignored target/ at run time. Commit
# the change: a test fails while the copies differ from the build.
mkdir -p packages/client/src/idl
cp target/idl/perpathon.json packages/client/src/idl/perpathon.json
cp target/types/perpathon.ts packages/client/src/idl/perpathon.ts

# pm-AMM's IDL: `idls/pm_amm.json` is the source of truth (Anchor's `declare_program!(pm_amm)` reads it from there),
# and the package keeps a committed copy for its Program and instruction builders.
cp idls/pm_amm.json packages/client/src/idl/pm_amm.json
