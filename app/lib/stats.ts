// What the stats page shows: totals over every race (from the League counters), one row per race, and the survival
// markets that have been settled. Pure except `readMarketResults`, which makes the one kind of read the page adds to
// the lobby's: the pm-AMM accounts of the markets of races that are over.
import type { LeagueStatus } from "@perpathon/client";
import type { Connection, PublicKey } from "@solana/web3.js";
import { readMarkets, type MarketRef, type Winner } from "./markets";
import { raceName, raceStatus, type LeagueEntry, type RaceStage } from "./races";

/** The cluster of every explorer link: this app only speaks to devnet. */
export const EXPLORER_CLUSTER = "devnet";

/** The explorer page of an account (a league, a market, a wallet or a program) on devnet. */
export function explorerUrl(address: PublicKey | string): string {
  const id = typeof address === "string" ? address : address.toBase58();
  return `https://explorer.solana.com/address/${id}?cluster=${EXPLORER_CLUSTER}`;
}

/** What is known of a market's settlement: `null` when its account is missing or is not a pm-AMM market. */
export type MarketResult = { resolved: boolean; winner: Winner | null };
/** pm-AMM market address (base58) to what the chain says about it. A market that was not read has no entry. */
export type MarketResults = ReadonlyMap<string, MarketResult | null>;

export type StatsTotals = {
  /** Every race the program holds, whatever its status. */
  leagues: number;
  byStatus: Record<LeagueStatus, number>;
  /** Seats taken, summed over the races. */
  players: number;
  /** Distinct wallets among them. */
  wallets: number;
  trades: bigint;
  /** Notional traded, in chips scaled by 1e6 (the unit of `League.volume_notional`). */
  volume: bigint;
  /** Survival markets the races have made, and how many of them are settled. */
  markets: number;
  settledMarkets: number;
};

export type StatsRace = {
  address: string;
  name: string;
  stage: RaceStage;
  /** The status text without a clock: "Registration", "Live, checkpoint 2 of 4", "Finished", "Cancelled". */
  label: string;
  players: number;
  trades: bigint;
  volume: bigint;
  markets: number;
  settledMarkets: number;
};

export type SettledMarket = {
  /** The pm-AMM market account. */
  market: string;
  league: string;
  leagueName: string;
  slot: number;
  /** The runner's wallet. */
  runner: string;
  /** YES: the runner survived. NO: the runner was out. `null` only if the market is resolved without a side. */
  winner: Winner | null;
};

export type Stats = { totals: StatsTotals; races: StatsRace[]; settled: SettledMarket[] };

/** The markets worth asking pm-AMM about: those of races that are over (a market cannot settle before). */
export function marketRefsToRead(entries: readonly LeagueEntry[]): MarketRef[] {
  return entries.flatMap(({ league }) =>
    league.status === "FINISHED" || league.status === "CANCELLED"
      ? league.players.flatMap((p) => (p.spectatorMarket ? [{ slot: p.index, market: p.spectatorMarket }] : []))
      : [],
  );
}

/** The status text of a race without the chain clock (a registration is not told apart as open or about to start). */
function statusOf(entry: LeagueEntry): { stage: RaceStage; label: string } {
  if (entry.league.status === "REGISTRATION") return { stage: "starting", label: "Registration" };
  const { stage, label } = raceStatus(entry.league, 0); // outside registration the clock plays no part
  return { stage, label };
}

/** Newest start first; the address breaks ties so the order does not depend on how the RPC listed the accounts. */
function newestFirst(a: LeagueEntry, b: LeagueEntry): number {
  return b.league.startTs - a.league.startTs || a.address.toBase58().localeCompare(b.address.toBase58());
}

/** The numbers of the stats page from every league and what is known of its markets. */
export function aggregateStats(entries: readonly LeagueEntry[], results: MarketResults): Stats {
  const totals: StatsTotals = {
    leagues: entries.length,
    byStatus: { REGISTRATION: 0, LIVE: 0, FINISHED: 0, CANCELLED: 0 },
    players: 0,
    wallets: 0,
    trades: 0n,
    volume: 0n,
    markets: 0,
    settledMarkets: 0,
  };
  const wallets = new Set<string>();
  const races: StatsRace[] = [];
  const settled: SettledMarket[] = [];

  for (const entry of [...entries].sort(newestFirst)) {
    const { league, address } = entry;
    const name = raceName(league);
    totals.byStatus[league.status] += 1;
    totals.players += league.players.length;
    totals.trades += league.tradeCount;
    totals.volume += league.volumeNotional;
    let markets = 0;
    let settledMarkets = 0;
    for (const player of league.players) {
      wallets.add(player.owner.toBase58());
      if (!player.spectatorMarket) continue;
      markets += 1;
      const result = results.get(player.spectatorMarket.toBase58());
      if (!result?.resolved) continue;
      settledMarkets += 1;
      settled.push({
        market: player.spectatorMarket.toBase58(),
        league: address.toBase58(),
        leagueName: name,
        slot: player.index,
        runner: player.owner.toBase58(),
        winner: result.winner,
      });
    }
    totals.markets += markets;
    totals.settledMarkets += settledMarkets;
    races.push({
      address: address.toBase58(),
      name,
      ...statusOf(entry),
      players: league.players.length,
      trades: league.tradeCount,
      volume: league.volumeNotional,
      markets,
      settledMarkets,
    });
  }
  totals.wallets = wallets.size;
  return { totals, races, settled };
}

/** `getMultipleAccounts` takes at most 100 keys. */
const READ_CHUNK = 100;

/**
 * The settlement of each market in `refs`: one `getMultipleAccountsInfo` per 100 markets, decoded with the pm-AMM IDL.
 * A market whose account is missing or not a pm-AMM market maps to `null`.
 */
export async function readMarketResults(
  connection: Pick<Connection, "getMultipleAccountsInfo">,
  refs: readonly MarketRef[],
): Promise<Map<string, MarketResult | null>> {
  const results = new Map<string, MarketResult | null>();
  for (let from = 0; from < refs.length; from += READ_CHUNK) {
    const entries = await readMarkets(connection, refs.slice(from, from + READ_CHUNK), null);
    for (const { market, pool } of entries) {
      results.set(market.toBase58(), pool ? { resolved: pool.resolved, winner: pool.winner } : null);
    }
  }
  return results;
}
