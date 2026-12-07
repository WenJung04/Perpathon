"use client";

import { fetchAllLeagues, onOfficialMint, type LeagueView } from "@perpathon/client";
import type { PublicKey } from "@solana/web3.js";
import { useProgram } from "./useProgram";
import { usePoll } from "./usePoll";

/** Every league is read in one `getProgramAccounts`, which is heavy: a slower poll than a single league's. */
export const LEAGUES_POLL_MS = 5_000;

export type LeagueEntry = { address: PublicKey; league: LeagueView };

/** The leagues of the program on the official mUSDC (a league on any other token is not listed), with their addresses, polled every 5 s. `leagues` is `null` until the first read. */
export function useLeagues(): { leagues: LeagueEntry[] | null; loading: boolean; error: Error | null; refresh: () => Promise<void> } {
  const program = useProgram();
  const { data, loading, error, refresh } = usePoll("leagues", async () => onOfficialMint(await fetchAllLeagues(program)), LEAGUES_POLL_MS);
  return { leagues: data, loading, error, refresh };
}
