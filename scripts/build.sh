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

anchor build "$@"

mkdir -p target/deploy target/idl target/types
cp "$CARGO_TARGET_DIR/deploy/perpathon.so" target/deploy/perpathon.so
cp "$CARGO_TARGET_DIR/deploy/perpathon-keypair.json" target/deploy/perpathon-keypair.json
cp "$CARGO_TARGET_DIR/idl/perpathon.json" target/idl/perpathon.json
cp "$CARGO_TARGET_DIR/types/perpathon.ts" target/types/perpathon.ts
