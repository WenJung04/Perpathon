import { describe, expect, it } from "vitest";
import { DAY_SECS, changeLabel, dayStats } from "@/lib/marketStats";

const NOW = 1_800_000_000;

/** A candle that opened `secsAgo` seconds before NOW. Flat unless a high, low or open is given. */
function candle(secsAgo: number, close: number, high = close, low = close, open = close) {
  return { time: NOW - secsAgo, open, high, low, close };
}

describe("dayStats", () => {
  it("measures the change against the close of the candle 24 h ago", () => {
    // The older candle (close 50) is before the 24 h mark: the base is the last candle at or before it.
    const candles = [candle(90_000, 50), candle(DAY_SECS, 100), candle(43_200, 105), candle(900, 108)];
    const stats = dayStats(candles, 110, NOW);
    expect(stats?.changePct).toBeCloseTo(10, 10);
  });

  it("falls back to the oldest candle's open when the history is shorter than a day", () => {
    const candles = [candle(3_600, 100, 100, 100, 80), candle(900, 101)];
    expect(dayStats(candles, 100, NOW)?.changePct).toBeCloseTo(25, 10);
  });

  it("covers the last 24 h and the live price in high and low", () => {
    const candles = [candle(90_000, 1, 999, 0.5), candle(DAY_SECS - 900, 100, 120, 95), candle(900, 101, 105, 99)];
    expect(dayStats(candles, 100, NOW)).toMatchObject({ high: 120, low: 95 });
    expect(dayStats(candles, 130, NOW)?.high).toBe(130);
    expect(dayStats(candles, 90, NOW)?.low).toBe(90);
  });

  it("uses the last close when there is no live price", () => {
    const stats = dayStats([candle(DAY_SECS, 100), candle(900, 110)], undefined, NOW);
    expect(stats?.changePct).toBeCloseTo(10, 10);
    expect(stats?.points.at(-1)).toBe(110);
  });

  it("gives the closes of the last 24 h and then the live price as points", () => {
    const candles = [candle(90_000, 1), candle(DAY_SECS, 100), candle(900, 110)];
    expect(dayStats(candles, 120, NOW)?.points).toEqual([100, 110, 120]);
  });

  it("returns null for no candles, one candle and only stale candles", () => {
    expect(dayStats([], 100, NOW)).toBeNull();
    expect(dayStats([candle(900, 100)], 100, NOW)).toBeNull();
    expect(dayStats([candle(100_000, 1), candle(95_000, 2)], 100, NOW)).toBeNull();
  });

  it("returns null for a zero base and for a live price that is not a positive number", () => {
    expect(dayStats([candle(DAY_SECS, 0), candle(900, 5)], 5, NOW)).toBeNull();
    const fine = [candle(DAY_SECS, 100), candle(900, 110)];
    expect(dayStats(fine, Number.NaN, NOW)).toBeNull();
    expect(dayStats(fine, 0, NOW)).toBeNull();
    expect(dayStats(fine, -3, NOW)).toBeNull();
  });
});

describe("changeLabel", () => {
  it("shows a gain as up with its size to one decimal", () => {
    expect(changeLabel(2.44)).toEqual({ tone: "up", arrow: "▲", text: "2.4%" });
  });

  it("shows a loss as down, without a minus sign in the text", () => {
    expect(changeLabel(-0.64)).toEqual({ tone: "down", arrow: "▼", text: "0.6%" });
  });

  it("shows a change that rounds to nothing as flat, never as minus zero", () => {
    expect(changeLabel(0.04)).toEqual({ tone: "flat", arrow: "", text: "0.0%" });
    expect(changeLabel(-0.04)).toEqual({ tone: "flat", arrow: "", text: "0.0%" });
  });

  it("shows a dash when there is no change to show", () => {
    expect(changeLabel(null)).toEqual({ tone: "flat", arrow: "", text: "–" });
  });
});
