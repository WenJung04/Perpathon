#!/usr/bin/env bash
# Build, then run the Rust (LiteSVM) tests. Arguments pass through to
# `cargo test`, e.g. scripts/test.sh -p perpathon --test spike_pm_amm
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/perpathon-target}"

"$ROOT/scripts/build.sh"
cd "$ROOT"
cargo test "$@"
