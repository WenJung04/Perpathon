import { formatPrice } from "@/lib/league";
import type { DayStats } from "@/lib/marketStats";
import { Change } from "./Change";

/** `24h ▲ 2.4%  High $155.10  Low $148.20` for the chart heading; just `24h –` when there are no stats. */
export function DayStatsLine({ stats }: { stats: DayStats | null }) {
  return (
    <p className="m-0 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-sm text-body">
      <span>24h</span>
      <Change changePct={stats?.changePct ?? null} />
      {stats && (
        <>
          <span className="num">High {formatPrice(stats.high)}</span>
          <span className="num">Low {formatPrice(stats.low)}</span>
        </>
      )}
    </p>
  );
}
