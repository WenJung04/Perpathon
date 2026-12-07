"use client";

import { fetchAllLeagues, onOfficialMint } from "@perpathon/client";
import { aggregateStats, marketRefsToRead, readMarketResults, type Stats } from "@/lib/stats";
import { usePoll } from "./usePoll";
import { useProgram } from "./useProgram";

/**
 * The stats page is a scoreboard, not a race: it reads every league (the lobby's `getProgramAccounts`) and the pm-AMM
 * accounts of the markets of finished races, and does so every 30 s. Never faster: the lobby already polls every 5 s.
 */
export const STATS_POLL_MS = 30_000;

/** The numbers of the stats page. `stats` is `null` until the first read; a later failed read keeps the last good one. */
export function useStats(): { stats: Stats | null; loading: boolean; error: Error | null } {
  const program = useProgram();
  const { data, loading, error } = usePoll(
    "stats",
    async () => {
      const leagues = onOfficialMint(await fetchAllLeagues(program));
      const results = await readMarketResults(program.provider.connection, marketRefsToRead(leagues));
      return aggregateStats(leagues, results);
    },
    STATS_POLL_MS,
  );
  return { stats: data, loading, error };
}
