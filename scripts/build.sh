#!/usr/bin/env bash
# Build the program inside WSL and mirror the outputs into ./target.
#
# /mnt/c is mounted root-owned here, so llvm-objcopy (the last step of
# `anchor build`) cannot write target/deploy on it. Build into a target dir on
# the Linux filesystem instead, then copy the artifacts into ./target for
# Windows-side consumers (IDL, TS types).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/perpathon-target}"

# A fresh target dir makes anchor generate a random program keypair, which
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
# `anchor build` had to generate one.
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
anchor build "$@"
check_program_id

mkdir -p target/deploy target/idl target/types
cp "$CARGO_TARGET_DIR/deploy/perpathon.so" target/deploy/perpathon.so
cp "$CARGO_TARGET_DIR/deploy/perpathon-keypair.json" target/deploy/perpathon-keypair.json
cp "$CARGO_TARGET_DIR/idl/perpathon.json" target/idl/perpathon.json
cp "$CARGO_TARGET_DIR/types/perpathon.ts" target/types/perpathon.ts
