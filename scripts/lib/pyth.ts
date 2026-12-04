// Node wrapper of the Pyth Pro helpers for the Perpathon scripts: .env loading, the secret masking, the
// devnet config file and a `fetchProUpdate` that reads the key from the environment. Everything else
// (the REST call and its retries, parsing, the ed25519 instruction) lives in `@perpathon/client`.
//
// The Pro key (`PYTH_API_KEY`) stays server-side: these helpers run in scripts, the keeper and backend
// routes, never in a browser.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fetchProUpdate as fetchProUpdateWith } from "@perpathon/client/server";
import { type Market, type ProUpdate } from "@perpathon/client";
import dotenv from "dotenv";

export { ageSecs, ed25519IxFor, markE6, marksE6, MARKETS, messageBytes } from "@perpathon/client";
export type { FeedPrice, Market, ProUpdate } from "@perpathon/client";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

/** Loads `<repo>/.env` (git-ignored). Existing process env wins. */
export function loadEnv(): void {
  dotenv.config({ path: path.join(REPO_ROOT, ".env"), quiet: true });
}

/** Env var that must be set, or a readable error that names it. */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set. Copy .env.example to .env and fill it in.`);
  }
  return value;
}

/**
 * Hides the secrets anywhere they appear in text: the whole `HELIUS_RPC_URL`,
 * the api key of that URL on its own, any other `api-key=` query value, and
 * the Pyth Pro key.
 */
export function mask(text: string): string {
  let out = text;
  const rpcUrl = process.env.HELIUS_RPC_URL;
  if (rpcUrl && rpcUrl.length >= 8) {
    out = out.split(rpcUrl).join("<rpc url>");
    try {
      const key = new URL(rpcUrl).searchParams.get("api-key");
      if (key && key.length >= 8) out = out.split(key).join("***");
    } catch {
      // not a URL: the whole value was masked above
    }
  }
  out = out.replace(/(api-key=)[^&\s"')]+/gi, "$1***");
  const token = process.env.PYTH_API_KEY;
  if (token && token.length >= 8) out = out.split(token).join("***");
  return out;
}

// ---------------------------------------------------------------------------
// Config

/** What `config/devnet.json` holds. The program pins the same Pro accounts (see `constants.rs`), and `@perpathon/client` the same addresses. */
export type DevnetConfig = {
  rpc: string;
  perpathonProgramId: string;
  pmAmmProgramId: string;
  mint: string;
  pythPro: {
    /** `POST` here with the key as a bearer token. */
    restUrl: string;
    /** The Pro verifier program and its storage PDA. */
    programId: string;
    storage: string;
    /** The devnet treasury, which the devnet storage names (mainnet's differs). It gets the 1 lamport fee. */
    treasury: string;
    /** Pro price feed IDs. */
    feeds: Record<Market, number>;
  };
};

export function loadDevnetConfig(): DevnetConfig {
  return JSON.parse(readFileSync(path.join(REPO_ROOT, "config", "devnet.json"), "utf8")) as DevnetConfig;
}

// ---------------------------------------------------------------------------
// Prices

/**
 * One `latest_price` request for SOL, BTC and ETH, as a signed Solana-format message, with the key from
 * `PYTH_API_KEY`. Fetch it right before the transaction that uses it: the program accepts a trade price
 * up to 10 s old and a liquidation or checkpoint price up to 5 s old.
 *
 * `notBeforeSecs` is for a checkpoint, whose price must be stamped at or after its deadline (a Unix time
 * in seconds): if the update is earlier, this waits out the gap and asks again, at most twice more.
 */
export async function fetchProUpdate(options: { notBeforeSecs?: number } = {}): Promise<ProUpdate> {
  loadEnv();
  const apiKey = requireEnv("PYTH_API_KEY");
  try {
    return await fetchProUpdateWith({
      apiKey,
      restUrl: loadDevnetConfig().pythPro.restUrl,
      notBeforeUs: options.notBeforeSecs === undefined ? undefined : BigInt(options.notBeforeSecs) * 1_000_000n,
    });
  } catch (error) {
    // The package hides the Pro key; this hides the RPC URL too.
    throw new Error(mask((error as Error).message));
  }
}
