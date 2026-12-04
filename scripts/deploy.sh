#!/usr/bin/env bash
# Deploy (or upgrade) the program on devnet through the Helius RPC in .env.
# Run `./scripts/build.sh` first: this ships the artifacts it syncs into ./target.
# The upgrade authority is the keypair of the Solana CLI config (the deploy wallet).
#
#   ./scripts/deploy.sh [--extend <bytes>] [solana program deploy arguments...]
#
# `solana program deploy` of Agave 4.x extends the program's data account itself
# when the new .so is larger (`--no-auto-extend` turns that off). `--extend <bytes>`
# is for headroom: it runs `solana program extend` for that many bytes first.
# (An upgrade trims the data account to the new .so again, so headroom does not
# last past the upgrade.) Other arguments pass through to `solana program deploy`.
#
# The RPC URL carries an api key. It is read here and never put on the screen:
# everything the Solana CLI prints goes through `mask`, which hides the URL and
# any `api-key=` value, errors included.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# shellcheck source=lib/agave.sh
. "$ROOT/scripts/lib/agave.sh"
use_agave_4

# `|| true`: a missing .env or key is reported below, not by a silent `set -e` exit.
URL=""
if [ -f .env ]; then
  URL="$(grep -E '^HELIUS_RPC_URL=' .env | head -1 | cut -d= -f2- | tr -d '\r"' || true)"
fi
if [ -z "$URL" ]; then
  echo "error: HELIUS_RPC_URL is not set in .env (copy .env.example to .env and fill it in)" >&2
  exit 1
fi
export URL

# Hides the whole URL, then any api-key value, in what is piped through it.
mask() {
  awk '{
    url = ENVIRON["URL"]; out = ""; line = $0
    while (url != "" && (i = index(line, url)) > 0) { out = out substr(line, 1, i - 1) "<rpc url>"; line = substr(line, i + length(url)) }
    print out line
  }' | sed -E 's/(api-key=)[^&[:space:]"'"'"')]+/\1***/g'
}

# Runs the Solana CLI on the RPC, output (stdout and stderr) masked. Fails if the CLI does.
sol() {
  solana "$@" --url "$URL" 2>&1 | mask
}

# The wallet's balance, or (failing, so `set -e` stops the caller's assignment) a masked error.
balance() {
  local out
  out="$(sol balance)" || { echo "error: cannot read the balance: $out" >&2; return 1; }
  echo "$out"
}

EXTEND=""
if [ "${1:-}" = "--extend" ]; then
  EXTEND="${2:-}"
  case "$EXTEND" in
    '' | *[!0-9]*) echo "error: --extend needs a number of bytes" >&2; exit 1 ;;
  esac
  shift 2
fi

PROGRAM_ID="$(solana address -k target/deploy/perpathon-keypair.json)"
echo "deploying perpathon.so as $PROGRAM_ID"
BEFORE="$(balance)"
echo "payer: $(solana address) balance before: $BEFORE"

if [ -n "$EXTEND" ]; then
  echo "extending the program's data account by $EXTEND bytes"
  sol program extend "$PROGRAM_ID" "$EXTEND"
fi

sol program deploy target/deploy/perpathon.so \
  --program-id target/deploy/perpathon-keypair.json "$@"

AFTER="$(balance)"
echo "balance after: $AFTER"
sol program show "$PROGRAM_ID"
