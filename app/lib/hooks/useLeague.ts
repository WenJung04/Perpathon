"use client";

import { fetchLeague, type LeagueView } from "@perpathon/client";
import { PublicKey } from "@solana/web3.js";
import { useMemo } from "react";
import type { Marks } from "@/lib/race";
import { useChainClock } from "./useChainClock";
import { usePoll } from "./usePoll";
import { usePrices } from "./usePrices";
import { useProgram } from "./useProgram";

/** A league account is polled at this interval (no websocket: public devnet RPCs drop them often). */
export const LEAGUE_POLL_MS = 2_000;

export type UseLeague = {
  /** The decoded league, `null` until the first read (or if there is no such league, see `notFound`). */
  league: LeagueView | null;
  /** The latest marks (e6 USD) for `rankSlots` and the equity maths; `null` until the first price arrives. */
  marks: Marks | null;
  /** The cluster's time in whole seconds at this render (the chain clock), for countdowns and "is the checkpoint due". */
  now: number;
  /** The read worked and there is no league account at that address (or the address is not a public key). */
  notFound: boolean;
  loading: boolean;
  error: Error | null;
  /** Reads the league now, e.g. right after a transaction. */
  refresh: () => Promise<void>;
};

function parseKey(address: string | null): PublicKey | null {
  if (!address) return null;
  try {
    return new PublicKey(address);
  } catch {
    return null;
  }
}

/**
 * One league, polled every 2 s, with live marks and the chain's clock. Pass the account address (a `PublicKey` or its
 * base58 string); `null` or `undefined` switches it off.
 */
export function useLeague(address: PublicKey | string | null | undefined): UseLeague {
  const program = useProgram();
  const clock = useChainClock();
  const { marks } = usePrices();
  const addressText = typeof address === "string" ? address : (address?.toBase58() ?? null);
  const key = useMemo(() => parseKey(addressText), [addressText]);
  const { data, loading, error, refresh } = usePoll(
    key ? `league:${key.toBase58()}` : null,
    async () => ({ league: await fetchLeague(program, key!) }),
    LEAGUE_POLL_MS,
  );
  const invalid = addressText !== null && key === null;
  return {
    league: data?.league ?? null,
    marks,
    now: clock.nowSecs(),
    notFound: invalid || (data !== null && data.league === null),
    loading,
    error,
    refresh,
  };
}
