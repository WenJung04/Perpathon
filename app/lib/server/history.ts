import "server-only";
import { MARKETS, type Market } from "@perpathon/client";

// The price history behind the chart on the race page: Pyth Pro's History API (the TradingView-style
// `/history` route of the same feed the program settles trades on), asked with the Pro key, which stays
// here. The page gets plain candles and never sees the key or Pyth's answer.

const HISTORY_URL = "https://pyth.dourolabs.app/v1/fixed_rate@200ms/history";

/** The candle sizes the page offers, in seconds by Pyth's resolution name (minutes). */
export const RESOLUTION_SECS = { "1": 60, "5": 300, "15": 900 } as const;
export type Resolution = keyof typeof RESOLUTION_SECS;

export type Candle = { time: number; open: number; high: number; low: number; close: number };

/** How many candles of history the chart starts with. */
export const CANDLES_SHOWN = 150;
/** A series is served from memory this long, so any number of viewers cost Pyth one call per series per interval. */
export const HISTORY_TTL_MS = 15_000;
const FETCH_TIMEOUT_MS = 8_000;

/** Pyth could not give history. `message` is safe to log: it never carries the key or Pyth's body. */
export class HistoryUnavailableError extends Error {
  override name = "HistoryUnavailableError";
}

export const isMarket = (value: string | null): value is Market => value !== null && (MARKETS as readonly string[]).includes(value);
export const isResolution = (value: string | null): value is Resolution => value !== null && Object.hasOwn(RESOLUTION_SECS, value);

const isNumbers = (value: unknown): value is number[] => Array.isArray(value) && value.every((x) => typeof x === "number" && Number.isFinite(x));

/** Candles from a TradingView UDF `history` answer (`{ s, t, o, h, l, c }`), oldest first. `[]` when Pyth has none. */
export function parseCandles(body: unknown): Candle[] {
  if (typeof body !== "object" || body === null) throw new HistoryUnavailableError("the history answer is not an object");
  const { s, t, o, h, l, c } = body as Record<string, unknown>;
  if (s === "no_data") return [];
  if (s !== "ok" || !isNumbers(t) || !isNumbers(o) || !isNumbers(h) || !isNumbers(l) || !isNumbers(c)) {
    throw new HistoryUnavailableError("the history answer has an unexpected shape");
  }
  if ([o, h, l, c].some((series) => series.length !== t.length)) throw new HistoryUnavailableError("the history series differ in length");
  const candles = t.map((time, i) => ({ time, open: o[i]!, high: h[i]!, low: l[i]!, close: c[i]! }));
  candles.sort((a, b) => a.time - b.time);
  return candles.filter((candle, i) => i === 0 || candle.time !== candles[i - 1]!.time);
}

type Entry = { at: number; promise: Promise<Candle[]> };
const cache = new Map<string, Entry>();

/** Forgets what is kept (tests). */
export function resetHistoryCache(): void {
  cache.clear();
}

export async function getCandles(
  market: Market,
  resolution: Resolution,
  options: { fetch?: typeof fetch; now?: () => number } = {},
): Promise<Candle[]> {
  const now = options.now ?? Date.now;
  const key = `${market}:${resolution}`;
  const hit = cache.get(key);
  if (hit && now() - hit.at < HISTORY_TTL_MS) return hit.promise;

  const apiKey = process.env.PYTH_API_KEY ?? "";
  if (!apiKey) throw new HistoryUnavailableError("PYTH_API_KEY is not set");
  const toSecs = Math.floor(now() / 1000);
  const fromSecs = toSecs - CANDLES_SHOWN * RESOLUTION_SECS[resolution];
  const url = `${HISTORY_URL}?symbol=${encodeURIComponent(`Crypto.${market}/USD`)}&resolution=${resolution}&from=${fromSecs}&to=${toSecs}`;
  const doFetch = options.fetch ?? fetch;

  const promise = (async () => {
    let response: Response;
    try {
      response = await doFetch(url, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), cache: "no-store" });
    } catch {
      throw new HistoryUnavailableError("Pyth history could not be reached");
    }
    if (!response.ok) throw new HistoryUnavailableError(`Pyth history answered HTTP ${response.status}`);
    return parseCandles(await response.json().catch(() => null));
  })();
  const entry = { at: now(), promise };
  cache.set(key, entry);
  // A failure is not kept: the next request asks again.
  promise.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return promise;
}
