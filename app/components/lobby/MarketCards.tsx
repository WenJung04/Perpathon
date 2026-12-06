"use client";

import { MARKETS } from "@perpathon/client";
import { Change } from "@/components/market/Change";
import { Sparkline } from "@/components/market/Sparkline";
import { useMarketStats } from "@/lib/hooks/useMarketStats";
import { formatPrice } from "@/lib/league";
import { changeLabel } from "@/lib/marketStats";

/** The three markets you trade, as cards: live Pyth price, 24h change, high and low, and a 24h sparkline. */
export function MarketCards() {
  const views = useMarketStats();
  return (
    <section aria-label="Markets" className="grid gap-4 sm:grid-cols-3">
      {MARKETS.map((market) => {
        const { price, stats } = views[market];
        return (
          <article key={market} aria-label={`${market}/USD`} className="flex flex-col gap-2 rounded-2xl bg-panel p-5">
            <div className="flex items-baseline justify-between gap-3">
              <h3 className="m-0 font-display text-[26px] font-bold">{market}/USD</h3>
              <Change changePct={stats?.changePct ?? null} />
            </div>
            <p className="num m-0 text-[28px] font-semibold leading-none">{price === null ? "–" : formatPrice(price)}</p>
            <Sparkline points={stats?.points ?? []} tone={changeLabel(stats?.changePct ?? null).tone} label={`${market} last 24 hours`} />
            <p className="num m-0 flex justify-between text-[13px] text-muted">
              <span>High {stats ? formatPrice(stats.high) : "–"}</span>
              <span>Low {stats ? formatPrice(stats.low) : "–"}</span>
            </p>
          </article>
        );
      })}
    </section>
  );
}
