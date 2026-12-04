// Runs Pyth's price pusher (`@pythnetwork/price-pusher`, `solana` subcommand)
// against devnet for the three pinned shard-0 feeds. Config comes from .env:
//   HELIUS_RPC_URL   devnet RPC (required)
//   KEYPAIR_PATH     funded devnet keypair that pays the push fees (required)
//   PYTH_API_KEY     Pyth API key, sent to Hermes as `Authorization: Bearer <key>` (required)
//   PYTH_HERMES_URL  Hermes base URL (default https://pyth.dourolabs.app/hermes)
//
//   npm run pusher            runs until Ctrl-C
// Child output is passed through `mask`, so RPC api keys and the Hermes token
// never reach the terminal or a log file.
import { spawn } from "node:child_process";
import path from "node:path";
import {
  assertPinnedAddresses,
  loadDevnetConfig,
  loadEnv,
  mask,
  PINNED_PUSH_ORACLE_ID,
  PINNED_SHARD_ID,
  REPO_ROOT,
  requireEnv,
} from "../lib/pyth.ts";

loadEnv();
assertPinnedAddresses();

const config = loadDevnetConfig();
if (config.pythShardId !== PINNED_SHARD_ID || config.pythPushOracleId !== PINNED_PUSH_ORACLE_ID) {
  throw new Error("config/devnet.json disagrees with the pinned shard / push oracle");
}

const rpc = requireEnv("HELIUS_RPC_URL");
const keypairPath = requireEnv("KEYPAIR_PATH");
const hermesUrl = process.env.PYTH_HERMES_URL || "https://pyth.dourolabs.app/hermes";
const hermesToken = requireEnv("PYTH_API_KEY");

const cli = path.join(REPO_ROOT, "node_modules", "@pythnetwork", "price-pusher", "dist", "index.cjs");
const args = [
  cli,
  "solana",
  "--endpoint", rpc,
  "--keypair-file", keypairPath,
  "--shard-id", String(config.pythShardId),
  "--pyth-contract-address", config.pythPushOracleId,
  "--price-service-endpoint", hermesUrl,
  "--price-config-file", path.join(REPO_ROOT, "scripts", "pusher", "price-config.yaml"),
  "--pushing-frequency", "5",
  "--polling-frequency", "2",
  // Devnet needs no priority fee; keep each push cheap.
  "--compute-unit-price-micro-lamports", "1000",
  // No Prometheus server on :9090.
  "--enable-metrics", "false",
];
// The pusher hands this to HermesClient, which sends `Authorization: Bearer <key>`
// on every REST call and on the SSE stream.
args.push("--hermes-access-token", hermesToken);

console.log(
  mask(`price pusher: shard ${config.pythShardId}, feeds SOL/BTC/ETH, hermes ${hermesUrl} (bearer token set)`),
);

const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
child.stdout.on("data", (chunk: Buffer) => process.stdout.write(mask(chunk.toString())));
child.stderr.on("data", (chunk: Buffer) => process.stderr.write(mask(chunk.toString())));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => child.kill(sig));
