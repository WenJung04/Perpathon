import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = 1_800_000_000;
const h = vi.hoisted(() => ({
  prices: null as Record<string, number> | null,
  candles: {} as Record<string, { time: number; open: number; high: number; low: number; close: number }[]>,
  priceArgs: [] as unknown[][],
  candleArgs: [] as unknown[][],
}));

vi.mock("@/lib/hooks/usePrices", () => ({
  usePrices: (...args: unknown[]) => {
    h.priceArgs.push(args);
    return { update: null, prices: h.prices, marks: null, error: null, loading: false, refresh: vi.fn() };
  },
}));
vi.mock("@/lib/hooks/useCandles", () => ({
  useCandles: (market: string, resolution: string, pollMs?: number) => {
    h.candleArgs.push([market, resolution, pollMs]);
    return { data: h.candles[market] ?? null, error: null, loading: false, refresh: vi.fn() };
  },
}));

import { useMarketStats } from "@/lib/hooks/useMarketStats";
import { dayStats } from "@/lib/marketStats";

const flat = (secsAgo: number, close: number) => ({ time: NOW - secsAgo, open: close, high: close, low: close, close });
const SOL_CANDLES = [flat(86_400, 100), flat(900, 108)];

describe("useMarketStats", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW * 1000));
    h.prices = { SOL: 110, BTC: 50_000, ETH: 3_000 };
    h.candles = { SOL: SOL_CANDLES };
    h.priceArgs = [];
    h.candleArgs = [];
  });
  afterEach(() => vi.useRealTimers());

  it("maps each market to its price and its 24h stats, with null stats where there is no history", () => {
    const { result } = renderHook(() => useMarketStats());
    expect(result.current.SOL).toEqual({ price: 110, stats: dayStats(SOL_CANDLES, 110, NOW) });
    expect(result.current.SOL.stats?.changePct).toBeCloseTo(10, 10);
    expect(result.current.BTC).toEqual({ price: 50_000, stats: null });
    expect(result.current.ETH).toEqual({ price: 3_000, stats: null });
  });

  it("has no prices while the price poll has nothing yet", () => {
    h.prices = null;
    const { result } = renderHook(() => useMarketStats());
    expect(result.current.SOL.price).toBeNull();
    expect(result.current.BTC.price).toBeNull();
    expect(result.current.ETH.price).toBeNull();
  });

  it("polls prices every 5 s and the 15-minute history every 60 s unless told otherwise", () => {
    renderHook(() => useMarketStats());
    expect(h.priceArgs[0]).toEqual([5_000]);
    expect(h.candleArgs).toEqual([
      ["SOL", "15", 60_000],
      ["BTC", "15", 60_000],
      ["ETH", "15", 60_000],
    ]);
    h.priceArgs = [];
    h.candleArgs = [];
    renderHook(() => useMarketStats({ priceMs: 2_000, historyMs: 30_000 }));
    expect(h.priceArgs[0]).toEqual([2_000]);
    expect(h.candleArgs[0]).toEqual(["SOL", "15", 30_000]);
  });
});
