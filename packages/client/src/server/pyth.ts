// The Pyth Pro (Lazer) price fetch, for servers: Next.js API routes, the keeper and scripts. It takes the
// API key as an option and reads nothing from the environment. Never import this from browser code.
import { PRO_ACCOUNTS } from "../pda.ts";
import { MARKETS, markE6, type FeedPrice, type Market, type ProUpdate } from "../types.ts";

export { MARKETS, markE6 };
export type { FeedPrice, Market, ProUpdate };

/** The Pro `latest_price` endpoint; `POST` here with the key as a bearer token. */
export const PRO_REST_URL = "https://pyth-lazer.dourolabs.app/v1/latest_price";

export type FetchProOptions = {
  /** The Pro key (`PYTH_API_KEY`). It never appears in an error message. */
  apiKey: string;
  restUrl?: string;
  /** For tests; default `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
  /**
   * The price must be stamped at or after this time, in microseconds (for a checkpoint, its deadline). If
   * the update is earlier, this waits out the gap and asks again, at most twice more.
   */
  notBeforeUs?: bigint | number | string;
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

type LatestPriceResponse = {
  solana?: { data?: string };
  parsed?: {
    timestampUs?: string | number;
    priceFeeds?: { priceFeedId: number; price?: string | number | null; exponent?: number | null }[];
  };
};

/**
 * Checks a `latest_price` response and turns it into a `ProUpdate`: the signed message must be well
 * formed, its own timestamp must equal `parsed.timestampUs`, and every market needs exactly one positive price.
 */
export function parseProResponse(body: unknown, feedIds: Record<Market, number> = PRO_ACCOUNTS.feeds): ProUpdate {
  const response = (body ?? {}) as LatestPriceResponse;
  const hex = response.solana?.data;
  if (!hex || !/^([0-9a-f]{2})+$/i.test(hex)) throw new Error("Pyth Pro answered without a hex `solana` message");
  const message = Buffer.from(hex, "hex");
  if (message.length < MESSAGE_PAYLOAD_OFFSET + 12) throw new Error(`Pyth Pro message is too short (${message.length} bytes)`);
  if (message.readUInt16LE(MESSAGE_PAYLOAD_SIZE_OFFSET) !== message.length - MESSAGE_PAYLOAD_OFFSET) {
    throw new Error("Pyth Pro message: the payload size does not match the message length");
  }

  const rawTimestamp = response.parsed?.timestampUs;
  if (rawTimestamp === undefined) throw new Error("Pyth Pro answered without `parsed.timestampUs`");
  const timestampUs = BigInt(rawTimestamp);
  if (message.readBigUInt64LE(PAYLOAD_TIMESTAMP_OFFSET) !== timestampUs) {
    throw new Error("Pyth Pro message: the signed timestamp differs from `parsed.timestampUs`");
  }

  const feeds = {} as Record<Market, FeedPrice>;
  const prices = {} as Record<Market, number>;
  for (const market of MARKETS) {
    const matches = (response.parsed?.priceFeeds ?? []).filter((f) => f.priceFeedId === feedIds[market]);
    const entry = matches.length === 1 ? matches[0]! : undefined;
    if (entry?.price === undefined || entry.price === null || entry.exponent === undefined || entry.exponent === null) {
      throw new Error(`Pyth Pro answered without a ${market} price (feed ${feedIds[market]})`);
    }
    const price = BigInt(entry.price);
    if (price <= 0n) throw new Error(`Pyth Pro ${market} price is not positive: ${price}`);
    feeds[market] = { price: price.toString(), exponent: entry.exponent };
    prices[market] = Number(price) * 10 ** entry.exponent;
  }
  return { messageHex: message.toString("hex"), timestampUs: timestampUs.toString(), prices, feeds };
}

/** Hides the key anywhere it appears in `text`, and any `api-key=` query value. */
function maskKey(text: string, apiKey: string): string {
  return text.split(apiKey).join("***").replace(/(api-key=)[^&\s"')]+/gi, "$1***");
}

/** `fetch failed` keeps its reason in `cause`: show both. */
function describeFetchError(error: unknown): string {
  const e = error as { message?: string; cause?: { message?: string; code?: string } };
  const cause = e.cause?.code ?? e.cause?.message;
  return cause ? `${e.message ?? "error"} (${cause})` : (e.message ?? String(error));
}

/**
 * One `latest_price` call. A network error, a 5xx and a 429 are tried again (up to REQUEST_ATTEMPTS
 * tries, with a short pause between them). A 4xx, such as a refused key, is not: asking again cannot help.
 */
async function requestLatestPrice(options: FetchProOptions): Promise<unknown> {
  const { apiKey, restUrl = PRO_REST_URL } = options;
  const doFetch = options.fetch ?? globalThis.fetch;
  const body = JSON.stringify({
    priceFeedIds: MARKETS.map((m) => PRO_ACCOUNTS.feeds[m]),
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
      response = await doFetch(restUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (lastTry) throw new Error(maskKey(`Pyth Pro request failed after ${attempt} tries: ${describeFetchError(error)}`, apiKey));
      await sleepMs(RETRY_PAUSES_MS[attempt - 1] ?? 750);
      continue;
    }
    const text = await response.text().catch(() => "");
    if (response.ok) {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new Error(maskKey(`Pyth Pro answered something that is not JSON: ${text.slice(0, 200)}`, apiKey));
      }
    }
    const retryable = response.status >= 500 || response.status === 429;
    if (!retryable || lastTry) {
      const tries = retryable ? ` after ${attempt} tries` : "";
      throw new Error(maskKey(`Pyth Pro answered HTTP ${response.status}${tries}: ${text.slice(0, 200)}`, apiKey));
    }
    await sleepMs(RETRY_PAUSES_MS[attempt - 1] ?? 750);
  }
}

/**
 * One `latest_price` request for SOL, BTC and ETH, as a signed Solana-format message. Fetch it right
 * before the transaction that uses it: the program accepts a trade price up to 10 s old and a
 * liquidation or checkpoint price up to 5 s old.
 */
export async function fetchProUpdate(options: FetchProOptions): Promise<ProUpdate> {
  if (!options.apiKey) throw new Error("fetchProUpdate needs the Pyth Pro api key");
  const parse = async () => parseProResponse(await requestLatestPrice(options));
  let update = await parse();
  if (options.notBeforeUs === undefined) return update;
  const notBeforeUs = BigInt(options.notBeforeUs);
  for (let attempt = 0; BigInt(update.timestampUs) < notBeforeUs; attempt++) {
    if (attempt === 2) {
      throw new Error(`Pyth Pro prices are still before ${notBeforeUs} us (latest ${update.timestampUs} us)`);
    }
    await sleepMs(Math.min(Number(notBeforeUs - BigInt(update.timestampUs)) / 1000 + 250, 5_000));
    update = await parse();
  }
  return update;
}
