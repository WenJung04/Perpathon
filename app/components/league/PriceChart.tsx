"use client";

import { MARKETS, type LeagueView, type Market, type SlotView } from "@perpathon/client";
import type { IChartApi, IPriceLine, ISeriesApi, UTCTimestamp } from "lightweight-charts";
import { useEffect, useId, useRef, useState } from "react";
import { CANDLE_SECS, useCandles, type Candle, type CandleResolution } from "@/lib/hooks/useCandles";
import { DayStatsLine } from "@/components/market/DayStatsLine";
import { formatPrice } from "@/lib/league";
import { dayStats } from "@/lib/marketStats";
import { liquidationPrice, type Marks } from "@/lib/race";
import { useTheme } from "@/lib/hooks/useTheme";
import { chartColors } from "@/lib/theme";

type Lib = typeof import("lightweight-charts");

const RESOLUTIONS: { value: CandleResolution; label: string }[] = [
  { value: "1", label: "1m" },
  { value: "5", label: "5m" },
  { value: "15", label: "15m" },
];

/** The candle the live price belongs to: the last one while its time is still running, else a new one opening at the last close. */
export function withLivePrice(last: Candle, price: number, nowSecs: number, candleSecs: number): Candle {
  const bucket = nowSecs - (nowSecs % candleSecs);
  if (bucket > last.time) return { time: bucket, open: last.close, high: Math.max(last.close, price), low: Math.min(last.close, price), close: price };
  return { ...last, high: Math.max(last.high, price), low: Math.min(last.low, price), close: price };
}

/**
 * A live candlestick chart of the market's Pyth Pro price (the price trades fill at): history from /api/history, the last
 * candle moved by the live price, and, when the runner holds a position in this market, lines at its entry and its liquidation
 * price. TradingView's open-source lightweight-charts draws it; the library loads only when this panel does.
 */
export function PriceChart({
  market,
  onMarketChange,
  prices,
  slot,
  marks,
  league,
}: {
  market: Market;
  onMarketChange: (market: Market) => void;
  prices: Record<Market, number> | null;
  slot: SlotView | null;
  marks: Marks | null;
  league: Pick<LeagueView, "maintBps">;
}) {
  const headingId = useId();
  const [resolution, setResolution] = useState<CandleResolution>("1");
  const [ready, setReady] = useState(false);
  const [broken, setBroken] = useState(false);
  const { data, error } = useCandles(market, resolution);
  // The 24h numbers always come from the 15-minute series, whatever candle size the chart shows.
  const day = useCandles(market, "15").data;

  const box = useRef<HTMLDivElement>(null);
  const lib = useRef<Lib | null>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const last = useRef<Candle | null>(null);
  const lines = useRef<IPriceLine[]>([]);
  const fitted = useRef<string | null>(null);
  /** The `market:size` whose candles the chart holds right now (`null` while it is empty or loading). */
  const seriesKey = useRef<string | null>(null);
  const key = `${market}:${resolution}`;

  // The chart itself: made once, in the browser, when the library has loaded.
  useEffect(() => {
    let disposed = false;
    let made: IChartApi | null = null;
    import("lightweight-charts")
      .then((mod) => {
        if (disposed || !box.current) return;
        const colors = chartColors();
        made = mod.createChart(box.current, {
          autoSize: true,
          layout: { background: { type: mod.ColorType.Solid, color: colors.background }, textColor: colors.text, fontSize: 12 },
          grid: { vertLines: { color: colors.grid }, horzLines: { color: colors.grid } },
          rightPriceScale: { borderVisible: false },
          timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
        });
        series.current = made.addSeries(mod.CandlestickSeries, {
          upColor: colors.up,
          downColor: colors.down,
          wickUpColor: colors.up,
          wickDownColor: colors.down,
          borderVisible: false,
        });
        lib.current = mod;
        chart.current = made;
        setReady(true);
      })
      .catch(() => setBroken(true));
    return () => {
      disposed = true;
      made?.remove();
      chart.current = null;
      series.current = null;
      lib.current = null;
    };
  }, []);

  // Light or dark was switched: the canvas cannot read CSS variables, so hand it the new colours.
  const theme = useTheme();
  useEffect(() => {
    if (!ready || !chart.current || !series.current || !lib.current) return;
    const colors = chartColors();
    chart.current.applyOptions({
      layout: { background: { type: lib.current.ColorType.Solid, color: colors.background }, textColor: colors.text },
      grid: { vertLines: { color: colors.grid }, horzLines: { color: colors.grid } },
    });
    series.current.applyOptions({ upColor: colors.up, downColor: colors.down, wickUpColor: colors.up, wickDownColor: colors.down });
  }, [ready, theme]);

  // A new market or candle size: the chart still holds the old candles, and the new market's live price must not be painted
  // on them (a BTC price on SOL candles squashes the whole chart for a second). Empty it at once; the history fills it again.
  useEffect(() => {
    if (!ready || !series.current) return;
    series.current.setData([]);
    last.current = null;
    seriesKey.current = null;
  }, [ready, key]);

  // The history: all of it when it arrives, and the view fitted once for each market and size.
  useEffect(() => {
    if (!ready || !series.current || !data || data.length === 0) return;
    series.current.setData(data.map((c) => ({ ...c, time: c.time as UTCTimestamp })));
    last.current = data[data.length - 1]!;
    seriesKey.current = key;
    const live = prices?.[market];
    if (live !== undefined) {
      last.current = withLivePrice(last.current, live, Math.floor(Date.now() / 1000), CANDLE_SECS[resolution]);
      series.current.update({ ...last.current, time: last.current.time as UTCTimestamp });
    }
    if (fitted.current !== key) {
      chart.current?.timeScale().fitContent();
      fitted.current = key;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the live price has its own effect below
  }, [ready, data, market, resolution]);

  // The live price moves the last candle.
  const live = prices?.[market];
  useEffect(() => {
    if (!ready || !series.current || !last.current || live === undefined) return;
    if (seriesKey.current !== key) return; // the chart holds another market's candles: wait for this one's history
    last.current = withLivePrice(last.current, live, Math.floor(Date.now() / 1000), CANDLE_SECS[resolution]);
    series.current.update({ ...last.current, time: last.current.time as UTCTimestamp });
  }, [ready, live, resolution, key]);

  // Lines for the runner's own position in this market.
  const position = slot?.positions[market];
  const entry = position && position.size !== 0n ? Number(position.entry) / 1e6 : null;
  const liquidation = slot && marks && entry !== null ? liquidationPrice(slot, market, marks, league.maintBps) : null;
  const liquidationCents = liquidation === null ? null : Math.round(liquidation * 100);
  useEffect(() => {
    const s = series.current;
    const mod = lib.current;
    if (!ready || !s || !mod) return;
    const made: IPriceLine[] = [];
    const colors = chartColors();
    if (entry !== null) {
      made.push(s.createPriceLine({ price: entry, color: colors.entry, lineWidth: 1, lineStyle: mod.LineStyle.Dashed, axisLabelVisible: true, title: "Entry" }));
    }
    if (liquidationCents !== null) {
      made.push(s.createPriceLine({ price: liquidationCents / 100, color: colors.down, lineWidth: 1, lineStyle: mod.LineStyle.Dashed, axisLabelVisible: true, title: "Liquidation" }));
    }
    lines.current = made;
    return () => {
      for (const line of made) s.removePriceLine(line);
    };
  }, [ready, entry, liquidationCents, theme]);

  const price = prices?.[market];
  const stats = day ? dayStats(day, price, Math.floor(Date.now() / 1000)) : null;
  const tab =(on: boolean) => `min-h-9 rounded-full px-3 text-[13px] font-bold ${on ? "bg-course text-onaccent" : "border border-rule bg-panel text-ink hover:bg-raised"}`;
  return (
    <section aria-labelledby={headingId} className="area-chart flex flex-col rounded-2xl bg-panel p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-col gap-0.5">
          <h2 id={headingId} className="m-0 flex items-baseline gap-3 font-display text-[30px] font-bold">
            {market}/USD
            <span className="num text-[22px] font-semibold text-body">{price !== undefined ? formatPrice(price) : "–"}</span>
          </h2>
          <DayStatsLine stats={stats} />
        </div>
        <div className="flex flex-wrap gap-1.5">
          <div role="group" aria-label="Chart market" className="flex gap-1.5">
            {MARKETS.map((m) => (
              <button key={m} type="button" aria-pressed={market === m} className={tab(market === m)} onClick={() => onMarketChange(m)}>
                {m}
              </button>
            ))}
          </div>
          <div role="group" aria-label="Candle size" className="flex gap-1.5">
            {RESOLUTIONS.map((r) => (
              <button key={r.value} type="button" aria-pressed={resolution === r.value} className={tab(resolution === r.value)} onClick={() => setResolution(r.value)}>
                {r.label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="relative min-h-[300px] flex-1">
        <div ref={box} role="img" aria-label={`${market} price chart`} className="absolute inset-0" />
        {(broken || (error && !data)) && (
          <p className="absolute inset-0 m-0 flex items-center justify-center text-body">
            {broken ? "The chart could not be loaded." : "The chart could not be loaded. We will keep trying."}
          </p>
        )}
        {!broken && !error && !data && (
          <p className="absolute inset-0 m-0 flex items-center justify-center text-body">
            Loading chart
          </p>
        )}
      </div>
      <p className="mb-0 mt-2 text-xs text-muted">
        Pyth Pro price, the one your trades fill at. Charts by{" "}
        <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer" className="underline">
          TradingView
        </a>
        .
      </p>
    </section>
  );
}
