"use client";

import { marksE6, type Market, type ProUpdate } from "@perpathon/client";
import { useMemo, useSyncExternalStore } from "react";
import { fetchPriceUpdate } from "@/lib/tx";
import type { Marks } from "@/lib/race";
import { usePoll } from "./usePoll";

/** How often /api/price is asked for display (the route allows 20 requests per 10 s per client). */
export const PRICE_POLL_MS = 2_000;
/** Components that poll within this window of each other share one request. */
const SHARE_MS = 1_000;

let shared: { at: number; promise: Promise<ProUpdate> } | null = null;

// The newest update any component has fetched. Every `usePrices` reads this, whatever interval it polls at, so one screen
// (the header strip, the chart heading and the trade ticket, say) never shows two different prices for the same coin.
let latest: ProUpdate | null = null;
const listeners = new Set<() => void>();

function publish(update: ProUpdate): void {
  if (latest && BigInt(update.timestampUs) < BigInt(latest.timestampUs)) return; // a late, older reply never replaces a newer one
  latest = update;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** /api/price, but one request serves every caller within a second, so any number of components can poll. */
export function fetchSharedPrice(): Promise<ProUpdate> {
  const now = Date.now(); // throttling only, never a freshness judgement
  if (shared && now - shared.at < SHARE_MS) return shared.promise;
  const promise = fetchPriceUpdate();
  shared = { at: now, promise };
  promise.then(publish, () => {
    if (shared?.promise === promise) shared = null; // a failure is not shared
  });
  return promise;
}

/** For tests. */
export function resetSharedPrice(): void {
  shared = null;
  latest = null;
}

export type Prices = {
  /** The latest signed update; keeps the last good one while a later poll fails. */
  update: ProUpdate | null;
  /** USD per unit, for display. */
  prices: Record<Market, number> | null;
  /** e6 USD, floored as the program does: what the race maths want. */
  marks: Marks | null;
  error: Error | null;
  loading: boolean;
  refresh: () => Promise<void>;
};

/**
 * The live SOL, BTC and ETH prices from /api/price, polled every 2 s while the tab is visible. These are for display and
 * for marking positions: a transaction fetches its own price right before signing (`sendPriced`), never this one.
 */
export function usePrices(intervalMs: number = PRICE_POLL_MS): Prices {
  // The poll only drives how often this component asks; what it shows is the newest update anyone has fetched.
  const { error, loading: polling, refresh } = usePoll("prices", fetchSharedPrice, intervalMs);
  const update = useSyncExternalStore(subscribe, () => latest, () => null);
  const marks = useMemo(() => (update ? marksE6(update) : null), [update]);
  return { update, prices: update?.prices ?? null, marks, error, loading: update === null && polling, refresh };
}
