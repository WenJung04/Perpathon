"use client";

import type { LeagueView } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { PublicKey } from "@solana/web3.js";
import { useCallback } from "react";
import { readMarketFees, readMarkets, type MarketEntry, type MarketFees, type MarketRef } from "@/lib/markets";
import { usePoll } from "./usePoll";

/** The pools are read every 5 s, like the balances (the league itself is 2 s): a pool only moves when someone bets. */
export const MARKETS_POLL_MS = 5_000;
/** The market account's fees only change while bets come in; a creator's sweep card does not need more than this. */
export const FEES_POLL_MS = 15_000;
/** Components that read the same markets within this window share one request (the survival list and the finish panel). */
const SHARE_MS = 1_500;

const shared = new Map<string, { at: number; read: Promise<MarketEntry[]> }>();

function readShared(key: string, read: () => Promise<MarketEntry[]>): Promise<MarketEntry[]> {
  const hit = shared.get(key);
  if (hit && Date.now() - hit.at < SHARE_MS) return hit.read;
  const entry = { at: Date.now(), read: read() };
  shared.set(key, entry);
  // A failed read must not be served again.
  entry.read.catch(() => {
    if (shared.get(key) === entry) shared.delete(key);
  });
  return entry.read;
}

/** Forgets the reads kept for sharing (tests: one test's chain must not answer the next). */
export function clearSharedMarketReads() {
  shared.clear();
}

export type UseMarkets = {
  /** One entry per featured runner that has a market, in slot order; `null` until the first read. */
  entries: MarketEntry[] | null;
  error: Error | null;
  /** Reads the pools and the wallet's tokens now (not from the shared read), e.g. right after a bet or a claim. */
  refresh: () => Promise<void>;
};

/** The league's spectator markets (the slots that have one) and the connected wallet's YES and NO tokens in each. */
export function useMarkets(league: LeagueView): UseMarkets {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const refs: MarketRef[] = league.players.flatMap((p) => (p.spectatorMarket ? [{ slot: p.index, market: p.spectatorMarket }] : []));
  const key = refs.length === 0 ? null : `markets:${refs.map((r) => r.market.toBase58()).join(",")}:${publicKey?.toBase58() ?? "-"}`;
  const { data, error, refresh } = usePoll(key, () => readShared(key!, () => readMarkets(connection, refs, publicKey)), MARKETS_POLL_MS);
  const refreshNow = useCallback(async () => {
    if (key) shared.delete(key);
    await refresh();
  }, [key, refresh]);
  return { entries: key === null ? [] : data, error, refresh: refreshNow };
}

export type UseMarketFees = { fees: MarketFees | null; refresh: () => Promise<void> };

/** What the league's market account holds for the creator to sweep. Off (`null`) unless `enabled` (the creator, race finished). */
export function useMarketFees(league: PublicKey, enabled: boolean): UseMarketFees {
  const { connection } = useConnection();
  const { data, refresh } = usePoll(enabled ? `fees:${league.toBase58()}` : null, () => readMarketFees(connection, league), FEES_POLL_MS);
  return { fees: data, refresh };
}
