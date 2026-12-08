"use client";

import type { LeagueView, Market } from "@perpathon/client";
import { useWallet } from "@solana/wallet-adapter-react";
import type { PublicKey } from "@solana/web3.js";
import { useMemo, useState } from "react";
import type { ChainClock } from "@/lib/hooks/useChainClock";
import type { Funds } from "@/lib/hooks/useFunds";
import { rankSlots, type Marks } from "@/lib/race";
import { CancelledPanel } from "./CancelledPanel";
import { CourseLine } from "./CourseLine";
import { CrankBar } from "./CrankBar";
import { JoinPanel } from "./JoinPanel";
import { Leaderboard } from "./Leaderboard";
import { PriceChart } from "./PriceChart";
import { RaceClock } from "./RaceClock";
import { RaceHeader } from "./RaceHeader";
import { RACE_SLOTS, type RaceContext, type RaceSlots } from "./slots";
import { TradeTicket } from "./TradeTicket";
import { Positions } from "./Positions";
import { YourRace } from "./YourRace";

/** Runners that are not racing (registration, finished, cancelled) hold their value in cash, so no price is needed to rank them. */
const NO_MARKS: Marks = { SOL: 0n, BTC: 0n, ETH: 0n };

/**
 * One race, by state. The parts are placed in DOM order for a phone (clock and status, the runner's race, the ticket, the
 * leaderboard, the course, markets); `.race-layout` puts them in the Main artboard's two columns from 1024 px up.
 *
 * - REGISTRATION: JoinPanel, the registered runners, markets; at the start time CrankBar offers "Start the race".
 * - LIVE: RaceClock, CourseLine, Leaderboard, TradeTicket, YourRace, Positions, markets, CrankBar (checkpoint, liquidations).
 * - FINISHED: the final leaderboard, with the `finish` and `markets` slots for Task 6b.
 * - CANCELLED: the refund.
 */
export function RaceView({
  address,
  league,
  marks,
  prices,
  clock,
  funds,
  onChanged,
  slots = RACE_SLOTS,
}: {
  address: PublicKey;
  league: LeagueView;
  /** Latest marks (e6 USD); `null` until the first price arrives. */
  marks: Marks | null;
  prices: Record<Market, number> | null;
  clock: ChainClock;
  funds: Funds;
  /** Read the race again now (after a transaction). */
  onChanged: () => void;
  slots?: RaceSlots;
}) {
  const wallet = useWallet();
  const nowSecs = clock.nowSecs();
  const me = wallet.publicKey ? (league.players.find((p) => p.owner.equals(wallet.publicKey!)) ?? null) : null;

  const live = league.status === "LIVE";
  // The chart is there to watch prices before the start as well; the ticket and the runner's own race are live only.
  const showChart = live || league.status === "REGISTRATION";
  // The market on the chart and on the ticket is one choice.
  const [market, setMarket] = useState<Market>("SOL");
  const waiting = live && marks === null;
  const rows = useMemo(() => (waiting ? [] : rankSlots(league, marks ?? NO_MARKS)), [waiting, league, marks]);
  const myRow = me ? (rows.find((r) => r.slot === me.index) ?? null) : null;
  const rankedCount = rows.filter((r) => r.status !== "out").length;
  const cutCount = waiting ? null : rows.filter((r) => r.wouldCut).length;

  const context: RaceContext = { address, league, rows, marks, nowSecs, clock, funds, me, onChanged };
  const Markets = slots.markets;
  const Finish = slots.finish;

  return (
    <main className={`race-layout${showChart ? " with-chart" : ""} mx-auto w-full max-w-[1360px] px-4 pb-14 pt-6 sm:px-8 sm:pt-7`}>
      <section aria-label="Race status" className="area-header flex flex-wrap items-end justify-between gap-x-12 gap-y-5">
        <RaceHeader league={league} myIndex={me?.index ?? null} nowSecs={nowSecs} />
        {(league.status === "REGISTRATION" || live) && <RaceClock league={league} nowSecs={nowSecs} cutCount={cutCount} />}
      </section>

      {league.status === "CANCELLED" ? (
        <CancelledPanel address={address} league={league} onChanged={onChanged} />
      ) : (
        <CrankBar address={address} league={league} rows={rows} clock={clock} onChanged={onChanged} />
      )}

      {live && me?.status === "ALIVE" && myRow && marks && (
        <YourRace slot={me} row={myRow} rankedCount={rankedCount} marks={marks} maintBps={league.maintBps} />
      )}
      {/* Before the chart in the page: on a phone the columns stack in this order, and Join is the action that matters. The desktop grid places both by area. */}
      {league.status === "REGISTRATION" && <JoinPanel address={address} league={league} nowSecs={nowSecs} funds={funds} onJoined={onChanged} />}
      {showChart && <PriceChart market={market} onMarketChange={setMarket} prices={prices} slot={me} marks={marks} league={league} />}
      {live && (
        <TradeTicket
          address={address}
          league={league}
          slot={me}
          marks={marks}
          prices={prices}
          clock={clock}
          onTraded={onChanged}
          market={market}
          onMarketChange={setMarket}
        />
      )}
      {league.status === "FINISHED" && Finish && (
        <div className="area-primary">
          <Finish {...context} />
        </div>
      )}

      {waiting ? (
        <p className="area-board m-0 rounded-2xl bg-panel p-6 text-body">Waiting for prices</p>
      ) : (
        league.status !== "CANCELLED" && (
          // One grid cell for both, so the positions sit right above the leaderboard.
          <div className="area-board flex min-w-0 flex-col gap-6">
            {live && me?.status === "ALIVE" && marks && (
              <Positions address={address} slot={me} marks={marks} maintBps={league.maintBps} clock={clock} onChanged={onChanged} />
            )}
            <Leaderboard rows={rows} league={league} me={wallet.publicKey ?? null} nowSecs={nowSecs} />
          </div>
        )
      )}

      {league.status !== "CANCELLED" && <CourseLine league={league} nowSecs={nowSecs} />}

      {league.status !== "CANCELLED" && Markets && (
        <div className="area-markets">
          <Markets {...context} />
        </div>
      )}

      <footer className="area-footer flex flex-wrap gap-x-6 gap-y-1.5 text-[13px] text-muted">
        <span>Prices from Pyth</span>
        <span>Survival markets on PREDICT&apos;s pm-AMM</span>
        <span>Solana devnet, play money</span>
      </footer>
    </main>
  );
}
