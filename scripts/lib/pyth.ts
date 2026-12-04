// Pyth Pro (Lazer) for the Perpathon scripts: .env loading, the REST fetch of a
// signed Solana-format price update, and the ed25519 verify instruction that
// goes in front of every price-taking instruction.
//
// The Pro key (`PYTH_API_KEY`) stays server-side: these helpers run in scripts,
// the keeper and backend routes, never in a browser.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createEd25519Instruction } from "@pythnetwork/pyth-lazer-solana-sdk";
import type { TransactionInstruction } from "@solana/web3.js";
import dotenv from "dotenv";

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

export const MARKETS = ["SOL", "BTC", "ETH"] as const;
export type Market = (typeof MARKETS)[number];

// ---------------------------------------------------------------------------
// Config

/** What `config/devnet.json` holds. The program pins the same Pro accounts (see `constants.rs`). */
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

/** A price as Pyth publishes it: `price × 10^exponent` USD. */
export type FeedPrice = { price: bigint; exponent: number };

export type ProUpdate = {
  /**
   * The Solana-format signed message: magic, signature, public key, payload
   * size and payload. It goes into the instruction as `price_message`, and an
   * ed25519 instruction verifies the same bytes.
   */
  message: Buffer;
  /** When Pyth published the update, in microseconds since the Unix epoch. */
  timestampUs: bigint;
  /** USD per unit (for display; floats). */
  prices: Record<Market, number>;
  /** The exact mantissa and exponent of each feed. */
  feeds: Record<Market, FeedPrice>;
  /** The marks in e6 USD as the program normalises them (floored), for sizing trades. */
  marksE6: Record<Market, bigint>;
};

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const REQUEST_TIMEOUT_MS = 10_000;

/** A Pro request is tried this many times, pausing between the tries. */
const REQUEST_ATTEMPTS = 3;
const RETRY_PAUSES_MS = [250, 750];

// Offsets in the Solana-format message (the Pro `solana` format):
// magic 4 | signature 64 | public key 32 | payload size u16 | payload, whose
// own magic (4) is followed by the timestamp in microseconds (u64 LE).
const MESSAGE_PAYLOAD_SIZE_OFFSET = 100;
const MESSAGE_PAYLOAD_OFFSET = 102;
const PAYLOAD_TIMESTAMP_OFFSET = MESSAGE_PAYLOAD_OFFSET + 4;

/** The mark of a price in e6 USD, floored as the program does. */
export function markE6({ price, exponent }: FeedPrice): bigint {
  const shift = 6 + exponent;
  return shift >= 0 ? price * 10n ** BigInt(shift) : price / 10n ** BigInt(-shift);
}

function toNumber({ price, exponent }: FeedPrice): number {
  return Number(price) * 10 ** exponent;
}

type LatestPriceResponse = {
  solana?: { data?: string };
  parsed?: {
    timestampUs?: string | number;
    priceFeeds?: { priceFeedId: number; price?: string | number | null; exponent?: number | null }[];
  };
};

/**
 * One `latest_price` call. A network error, a 5xx and a 429 are tried again (up
 * to REQUEST_ATTEMPTS tries, with a short pause between them). A 4xx, such as a
 * refused key, is not: asking again cannot help.
 */
async function requestLatestPrice(): Promise<LatestPriceResponse> {
  loadEnv();
  const key = requireEnv("PYTH_API_KEY");
  const { restUrl, feeds } = loadDevnetConfig().pythPro;
  const body = JSON.stringify({
    priceFeedIds: MARKETS.map((m) => feeds[m]),
    properties: ["price", "exponent"],
    formats: ["solana"],
    channel: "fixed_rate@200ms",
    jsonBinaryEncoding: "hex",
    parsed: true,
  });
  for (let attempt = 1; ; attempt++) {
    const lastTry = attempt >= REQUEST_ATTEMPTS;
    let response: Response;
    try {
      response = await fetch(restUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (lastTry) throw new Error(mask(`Pyth Pro request failed after ${attempt} tries: ${describeFetchError(error)}`));
      await sleepMs(RETRY_PAUSES_MS[attempt - 1] ?? 750);
      continue;
    }
    const text = await response.text().catch(() => "");
    if (response.ok) {
      try {
        return JSON.parse(text) as LatestPriceResponse;
      } catch {
        throw new Error(mask(`Pyth Pro answered something that is not JSON: ${text.slice(0, 200)}`));
      }
    }
    const retryable = response.status >= 500 || response.status === 429;
    if (!retryable || lastTry) {
      const tries = retryable ? ` after ${attempt} tries` : "";
      throw new Error(mask(`Pyth Pro answered HTTP ${response.status}${tries}: ${text.slice(0, 200)}`));
    }
    await sleepMs(RETRY_PAUSES_MS[attempt - 1] ?? 750);
  }
}

/** `fetch failed` keeps its reason in `cause`: show both. */
function describeFetchError(error: unknown): string {
  const e = error as { message?: string; cause?: { message?: string; code?: string } };
  const cause = e.cause?.code ?? e.cause?.message;
  return cause ? `${e.message ?? "error"} (${cause})` : (e.message ?? String(error));
}

function toProUpdate(body: LatestPriceResponse): ProUpdate {
  const hex = body.solana?.data;
  if (!hex || !/^([0-9a-f]{2})+$/i.test(hex)) throw new Error("Pyth Pro answered without a hex `solana` message");
  const message = Buffer.from(hex, "hex");
  if (message.length < MESSAGE_PAYLOAD_OFFSET + 12) throw new Error(`Pyth Pro message is too short (${message.length} bytes)`);
  if (message.readUInt16LE(MESSAGE_PAYLOAD_SIZE_OFFSET) !== message.length - MESSAGE_PAYLOAD_OFFSET) {
    throw new Error("Pyth Pro message: the payload size does not match the message length");
  }

  const rawTimestamp = body.parsed?.timestampUs;
  if (rawTimestamp === undefined) throw new Error("Pyth Pro answered without `parsed.timestampUs`");
  const timestampUs = BigInt(rawTimestamp);
  if (message.readBigUInt64LE(PAYLOAD_TIMESTAMP_OFFSET) !== timestampUs) {
    throw new Error("Pyth Pro message: the signed timestamp differs from `parsed.timestampUs`");
  }

  const { feeds: ids } = loadDevnetConfig().pythPro;
  const feeds = {} as Record<Market, FeedPrice>;
  for (const market of MARKETS) {
    const matches = (body.parsed?.priceFeeds ?? []).filter((f) => f.priceFeedId === ids[market]);
    const entry = matches.length === 1 ? matches[0]! : undefined;
    if (entry?.price === undefined || entry.price === null || entry.exponent === undefined || entry.exponent === null) {
      throw new Error(`Pyth Pro answered without a ${market} price (feed ${ids[market]})`);
    }
    const price = BigInt(entry.price);
    if (price <= 0n) throw new Error(`Pyth Pro ${market} price is not positive: ${price}`);
    feeds[market] = { price, exponent: entry.exponent };
  }
  return {
    message,
    timestampUs,
    feeds,
    prices: { SOL: toNumber(feeds.SOL), BTC: toNumber(feeds.BTC), ETH: toNumber(feeds.ETH) },
    marksE6: { SOL: markE6(feeds.SOL), BTC: markE6(feeds.BTC), ETH: markE6(feeds.ETH) },
  };
}

/** Age of an update in seconds against the local clock (negative if it is ahead). */
export function ageSecs(update: ProUpdate, nowMs: number = Date.now()): number {
  return (nowMs * 1000 - Number(update.timestampUs)) / 1e6;
}

/**
 * One `latest_price` request for SOL, BTC and ETH, as a signed Solana-format
 * message. Fetch it right before the transaction that uses it: the program
 * accepts a trade price up to 10 s old and a liquidation or checkpoint price up
 * to 5 s old.
 *
 * `notBeforeSecs` is for a checkpoint, whose price must be stamped at or after
 * its deadline (a Unix time in seconds): if the update is earlier, this waits
 * out the gap and asks again, at most twice more.
 */
export async function fetchProUpdate(options: { notBeforeSecs?: number } = {}): Promise<ProUpdate> {
  let update = toProUpdate(await requestLatestPrice());
  if (options.notBeforeSecs === undefined) return update;
  const notBeforeUs = BigInt(options.notBeforeSecs) * 1_000_000n;
  for (let attempt = 0; update.timestampUs < notBeforeUs; attempt++) {
    if (attempt === 2) {
      throw new Error(`Pyth Pro prices are still before ${options.notBeforeSecs} (latest ${update.timestampUs} us)`);
    }
    await sleepMs(Math.min(Number(notBeforeUs - update.timestampUs) / 1000 + 250, 5_000));
    update = toProUpdate(await requestLatestPrice());
  }
  return update;
}

// ---------------------------------------------------------------------------
// The ed25519 verify instruction

/**
 * The ed25519 instruction that verifies `message`, to sit immediately before
 * the program instruction that carries it as `price_message`.
 *
 * - `programIxIndex`: the index, in the transaction, of that program
 *   instruction (the ed25519 instruction is at `programIxIndex - 1`).
 * - `messageOffset`: where the message starts in the program instruction's
 *   data, i.e. `data.length - message.length` since it is the last argument.
 *
 * The instruction's offsets all point into the program instruction's own data,
 * so the signature that is verified and the bytes the program reads are the
 * same bytes: signature at `offset + 4`, public key at `+ 68`, payload at
 * `+ 102`, and every instruction index set to `programIxIndex`.
 */
export function ed25519IxFor(message: Buffer, programIxIndex: number, messageOffset: number): TransactionInstruction {
  return createEd25519Instruction(message, programIxIndex, messageOffset);
}
