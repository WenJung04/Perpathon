"use client";

import { MARKETS } from "@perpathon/client";
import { useMarketStats } from "@/lib/hooks/useMarketStats";
import { formatPrice } from "@/lib/league";
import { Change } from "./Change";

/**
 * The slim row under the header's bar: each market's live Pyth price and 24h change. It always shows all three, with
 * dashes until the numbers arrive (or if they never do), so it never jumps. On a very narrow screen it scrolls inside its
 * own row, never the page.
 */
export function MarketStrip() {
  const views = useMarketStats();
  return (
    <section aria-label="Market prices" className="border-t border-white/10">
      <div className="mx-auto flex max-w-[1360px] gap-x-5 overflow-x-auto px-4 py-1.5 text-sm sm:gap-x-7 sm:px-8">
        {MARKETS.map((market) => {
          const { price, stats } = views[market];
          // On a phone the change goes under the price so all three markets fit in the row.
          return (
            <div key={market} className="flex shrink-0 flex-col sm:flex-row sm:items-baseline sm:gap-2">
              <span className="flex items-baseline gap-2">
                <span className="font-semibold text-mist">{market}</span>
                <span className="num text-white">{price === null ? "–" : formatPrice(price)}</span>
              </span>
              <Change changePct={stats?.changePct ?? null} onDark />
            </div>
          );
        })}
      </div>
    </section>
  );
}
