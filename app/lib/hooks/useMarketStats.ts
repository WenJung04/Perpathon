"use client";

import type { Market } from "@perpathon/client";
import { dayStats, type DayStats } from "@/lib/marketStats";
import { useCandles } from "./useCandles";
import { usePrices } from "./usePrices";

/** The strip and the lobby cards do not need a price every 2 s the way a trade does. */
export const STRIP_PRICE_MS = 5_000;
/** The 15-minute history only moves by a candle every 15 minutes. */
export const STRIP_HISTORY_MS = 60_000;

export type MarketView = { price: number | null; stats: DayStats | null };

/**
 * What the market strip and the lobby cards show: each market's live Pyth price and its 24h stats from the 15-minute
 * history. Either part is `null` until it has loaded (or if its request fails): the page shows a dash, not an error.
 */
export function useMarketStats(options: { priceMs?: number; historyMs?: number } = {}): Record<Market, MarketView> {
  const { priceMs = STRIP_PRICE_MS, historyMs = STRIP_HISTORY_MS } = options;
  const { prices } = usePrices(priceMs);
  // One call per market, spelled out: hooks cannot go in a loop.
  const sol = useCandles("SOL", "15", historyMs).data;
  const btc = useCandles("BTC", "15", historyMs).data;
  const eth = useCandles("ETH", "15", historyMs).data;
  const nowSecs = Math.floor(Date.now() / 1000);

  const view = (market: Market, candles: typeof sol): MarketView => {
    const price = prices?.[market] ?? null;
    return { price, stats: candles ? dayStats(candles, price ?? undefined, nowSecs) : null };
  };
  return { SOL: view("SOL", sol), BTC: view("BTC", btc), ETH: view("ETH", eth) };
}
