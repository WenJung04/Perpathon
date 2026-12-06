import type { Candle } from "@/lib/hooks/useCandles";

export const DAY_SECS = 86_400;

/** What the market strip, the lobby cards and the chart heading show for one market. */
export type DayStats = {
  /** Percent change against the price a day ago. */
  changePct: number;
  /** Highest and lowest price of the last 24 h, the live price included. */
  high: number;
  low: number;
  /** The closes of the last 24 h and then the live price: the sparkline. */
  points: number[];
};

/**
 * The 24 h numbers of a market from its 15-minute candles (oldest first) and the live price. The change is measured against
 * the close of the last candle at or before 24 h ago, or the oldest candle's open when the history is shorter. `null` when
 * there is too little to say anything (fewer than two candles, nothing from the last day, a base or price that is not a
 * positive number): the page shows a dash then, never a made-up number.
 */
export function dayStats(candles: readonly Candle[], livePrice: number | undefined, nowSecs: number): DayStats | null {
  if (candles.length < 2) return null;
  const current = livePrice ?? candles[candles.length - 1]!.close;
  if (!Number.isFinite(current) || current <= 0) return null;

  const since = nowSecs - DAY_SECS;
  const day = candles.filter((c) => c.time >= since);
  if (day.length === 0) return null;

  let baseCandle: Candle | undefined;
  for (const c of candles) if (c.time <= since) baseCandle = c;
  const base = baseCandle ? baseCandle.close : candles[0]!.open;
  if (!Number.isFinite(base) || base <= 0) return null;

  return {
    changePct: ((current - base) / base) * 100,
    high: Math.max(current, ...day.map((c) => c.high)),
    low: Math.min(current, ...day.map((c) => c.low)),
    points: [...day.map((c) => c.close), current],
  };
}

export type ChangeLabel = { tone: "up" | "down" | "flat"; arrow: "▲" | "▼" | ""; text: string };

/** How a percent change reads: an arrow and its size to one decimal. A change that rounds to nothing is flat, never "−0.0%". */
export function changeLabel(changePct: number | null): ChangeLabel {
  if (changePct === null || !Number.isFinite(changePct)) return { tone: "flat", arrow: "", text: "–" };
  const text = `${Math.abs(changePct).toFixed(1)}%`;
  if (text === "0.0%") return { tone: "flat", arrow: "", text };
  return changePct > 0 ? { tone: "up", arrow: "▲", text } : { tone: "down", arrow: "▼", text };
}
