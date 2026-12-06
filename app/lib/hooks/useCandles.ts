"use client";

import type { Market } from "@perpathon/client";
import { usePoll, type Polled } from "./usePoll";

export type Candle = { time: number; open: number; high: number; low: number; close: number };
/** Candle size in minutes, as /api/history names it. */
export type CandleResolution = "1" | "5" | "15";

export const CANDLE_SECS: Record<CandleResolution, number> = { "1": 60, "5": 300, "15": 900 };
/** History only needs refreshing now and then: the live candle is moved by the price poll. */
export const CANDLES_POLL_MS = 30_000;
const FETCH_TIMEOUT_MS = 10_000;

async function fetchCandles(market: Market, resolution: CandleResolution): Promise<Candle[]> {
  const response = await fetch(`/api/history?market=${market}&resolution=${resolution}`, { cache: "no-store", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`history answered ${response.status}`);
  const body = (await response.json()) as { candles?: Candle[] };
  if (!Array.isArray(body.candles)) throw new Error("history answered without candles");
  return body.candles;
}

/** The recent candles of `market` (from /api/history), re-read every 30 s unless `pollMs` says otherwise; a new market or size starts over. */
export function useCandles(market: Market, resolution: CandleResolution, pollMs: number = CANDLES_POLL_MS): Polled<Candle[]> {
  return usePoll(`candles:${market}:${resolution}`, () => fetchCandles(market, resolution), pollMs);
}
