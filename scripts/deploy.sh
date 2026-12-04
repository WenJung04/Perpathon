#!/usr/bin/env bash
# Deploy (or upgrade) the program on devnet through the Helius RPC in .env.
# Run `./scripts/build.sh` first: this ships the artifacts it syncs into ./target.
# The upgrade authority is the keypair of the Solana CLI config (the deploy wallet).
# Extra arguments pass through to `solana program deploy`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# shellcheck source=lib/agave.sh
. "$ROOT/scripts/lib/agave.sh"
use_agave_4

# The RPC URL carries an api key, so it is read here and never echoed.
URL="$(grep -E '^HELIUS_RPC_URL=' .env | head -1 | cut -d= -f2- | tr -d '\r"')"
if [ -z "$URL" ]; then
  echo "error: HELIUS_RPC_URL is not set in .env" >&2
  exit 1
fi

PROGRAM_ID="$(solana address -k target/deploy/perpathon-keypair.json)"
echo "deploying perpathon.so as $PROGRAM_ID"
echo "payer: $(solana address) balance before: $(solana balance --url "$URL")"

solana program deploy target/deploy/perpathon.so \
  --program-id target/deploy/perpathon-keypair.json \
  --url "$URL" "$@" 2>&1 | sed -E 's/(api-key=)[^&[:space:]]+/\1***/g'

echo "balance after: $(solana balance --url "$URL")"
solana program show "$PROGRAM_ID" --url "$URL" 2>&1 | sed -E 's/(api-key=)[^&[:space:]]+/\1***/g'
