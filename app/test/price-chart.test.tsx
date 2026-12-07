import type { Market } from "@perpathon/client";
import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setTheme } from "@/lib/theme";
import type { Candle } from "@/lib/hooks/useCandles";

const h = vi.hoisted(() => ({
  series: { setData: vi.fn(), update: vi.fn(), createPriceLine: vi.fn(() => ({})), removePriceLine: vi.fn(), applyOptions: vi.fn() },
  chartOptions: vi.fn(),
  /** The candles the hook hands out, by `market:resolution`; a missing key is a history still loading. */
  candles: {} as Record<string, unknown[]>,
}));

// jsdom has no canvas: record what the chart is told instead of drawing it.
vi.mock("lightweight-charts", () => {
  const chart = { addSeries: vi.fn(() => h.series), timeScale: () => ({ fitContent: vi.fn() }), remove: vi.fn(), applyOptions: h.chartOptions };
  return { createChart: vi.fn(() => chart), ColorType: { Solid: "solid" }, CandlestickSeries: {}, LineStyle: { Dashed: 2 } };
});
vi.mock("@/lib/hooks/useCandles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hooks/useCandles")>()),
  useCandles: (market: string, resolution: string) => ({
    data: h.candles[`${market}:${resolution}`] ?? null,
    error: null,
    loading: false,
    refresh: async () => {},
  }),
}));

import { PriceChart } from "@/components/league/PriceChart";

const NOW = Math.floor(Date.now() / 1000);
const candlesAround = (price: number): Candle[] =>
  [3, 2, 1].map((back) => ({ time: NOW - (NOW % 60) - back * 60, open: price, high: price + 1, low: price - 1, close: price }));
const PRICES: Record<Market, number> = { SOL: 60, BTC: 46_000, ETH: 1_450 };
const props = (market: Market) => ({ market, onMarketChange: vi.fn(), prices: PRICES, slot: null, marks: null, league: { maintBps: 250 } });

beforeEach(() => {
  delete document.documentElement.dataset.theme;
  h.series.applyOptions.mockClear();
  h.chartOptions.mockClear();
  h.series.setData.mockClear();
  h.series.update.mockClear();
  h.candles = { "SOL:1": candlesAround(60), "SOL:15": candlesAround(60), "BTC:15": candlesAround(46_000), "ETH:15": candlesAround(1_450) };
});

describe("PriceChart: switching the market", () => {
  it("never paints the new market's live price onto the old market's candles while the new history loads", async () => {
    const { rerender } = render(<PriceChart {...props("SOL")} />);
    await waitFor(() => expect(h.series.setData).toHaveBeenCalled());
    h.series.update.mockClear();
    h.series.setData.mockClear();

    // BTC is picked, and its 1-minute history has not arrived yet.
    rerender(<PriceChart {...props("BTC")} />);

    for (const [candle] of h.series.update.mock.calls as [Candle][]) {
      expect(candle.close, "a BTC price on a chart that still holds SOL candles").not.toBe(PRICES.BTC);
    }
    // The old market's candles are gone, so nothing wrong is on screen while it loads.
    expect(h.series.setData).toHaveBeenLastCalledWith([]);
  });

  it("draws the new market from its own history, with its live price on the last candle", async () => {
    const { rerender } = render(<PriceChart {...props("SOL")} />);
    await waitFor(() => expect(h.series.setData).toHaveBeenCalled());
    rerender(<PriceChart {...props("BTC")} />);
    h.series.update.mockClear();

    h.candles["BTC:1"] = candlesAround(46_000);
    rerender(<PriceChart {...props("BTC")} />);

    await waitFor(() => expect(h.series.setData).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ close: 46_000 })])));
    expect(h.series.update).toHaveBeenLastCalledWith(expect.objectContaining({ close: PRICES.BTC }));
  });

  it("keeps moving the last candle with the live price while the market stays the same", async () => {
    const { rerender } = render(<PriceChart {...props("SOL")} />);
    await waitFor(() => expect(h.series.setData).toHaveBeenCalled());
    h.series.update.mockClear();
    rerender(<PriceChart {...props("SOL")} prices={{ ...PRICES, SOL: 61.5 }} />);
    expect(h.series.update).toHaveBeenLastCalledWith(expect.objectContaining({ close: 61.5 }));
  });
});

describe("PriceChart: switching light and dark", () => {
  it("gives the canvas the new theme's colours, because a canvas cannot read CSS variables", async () => {
    render(<PriceChart {...props("SOL")} />);
    await waitFor(() => expect(h.series.setData).toHaveBeenCalled());
    h.series.applyOptions.mockClear();
    h.chartOptions.mockClear();

    act(() => setTheme("light"));

    await waitFor(() => expect(h.chartOptions).toHaveBeenCalled());
    expect(h.chartOptions).toHaveBeenLastCalledWith(expect.objectContaining({ layout: expect.objectContaining({ textColor: expect.any(String) }), grid: expect.anything() }));
    expect(h.series.applyOptions).toHaveBeenLastCalledWith(expect.objectContaining({ upColor: expect.any(String), downColor: expect.any(String) }));
  });
});
