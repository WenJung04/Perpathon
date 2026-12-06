"use client";

import Link from "next/link";
import { MINT, PM_AMM_PROGRAM_ID, PROGRAM_ID } from "@perpathon/client";
import type { ReactNode } from "react";
import { RaceStatusLabel } from "@/components/RaceStatusLabel";
import { shortAddress } from "@/components/WalletButton";
import { useStats, STATS_POLL_MS } from "@/lib/hooks/useStats";
import { formatChips } from "@/lib/league";
import { explorerUrl, type SettledMarket, type Stats, type StatsRace } from "@/lib/stats";

/** Chips are scaled by 1e6 on chain (like mUSDC): whole chips, with thousands separators. */
const chips = (scaled: bigint) => formatChips(Number(scaled / 1_000_000n));
const count = (n: bigint | number) => formatChips(Number(n));

const linkClass = "inline-flex min-h-11 items-center text-course underline-offset-2 hover:text-ink hover:underline";
const RACE_COLUMNS = "md:grid-cols-[minmax(130px,1.1fr)_minmax(170px,1.3fr)_90px_90px_150px_120px_100px]";
const RACE_ROW = `grid grid-cols-2 items-center gap-x-4 gap-y-1 px-4 md:gap-y-0 md:px-6 ${RACE_COLUMNS}`;
const SETTLED_COLUMNS = "md:grid-cols-[minmax(130px,1fr)_minmax(130px,1fr)_minmax(200px,1.4fr)_100px]";
const SETTLED_ROW = `grid grid-cols-2 items-center gap-x-4 gap-y-1 px-4 md:gap-y-0 md:px-6 ${SETTLED_COLUMNS}`;

function Tile({ label, value, note }: { label: string; value: string; note: ReactNode }) {
  return (
    <div className="min-w-0 rounded-[14px] bg-panel px-5 py-[18px]">
      <dt className="text-[13px] text-muted">{label}</dt>
      <dd className="m-0">
        <span className="num block truncate font-mono text-[28px] font-semibold leading-none sm:text-[32px]">{value}</span>
        <span className="mt-2 block text-sm text-body">{note}</span>
      </dd>
    </div>
  );
}

/** "2 live, 5 finished": only the statuses that have a race. */
function statusNote(stats: Stats): string {
  const { byStatus } = stats.totals;
  const parts = [
    byStatus.LIVE > 0 && `${byStatus.LIVE} live`,
    byStatus.REGISTRATION > 0 && `${byStatus.REGISTRATION} open`,
    byStatus.FINISHED > 0 && `${byStatus.FINISHED} finished`,
    byStatus.CANCELLED > 0 && `${byStatus.CANCELLED} cancelled`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "none yet";
}

function Totals({ stats }: { stats: Stats }) {
  const { totals } = stats;
  return (
    <dl aria-label="Totals" className="m-0 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
      <Tile label="Races" value={count(totals.leagues)} note={statusNote(stats)} />
      <Tile label="Players" value={count(totals.players)} note={`${count(totals.wallets)} distinct ${totals.wallets === 1 ? "wallet" : "wallets"}`} />
      <Tile label="Trades" value={count(totals.trades)} note="leveraged trades in races" />
      <Tile label="Volume" value={chips(totals.volume)} note="chips of notional traded" />
      <Tile
        label="Survival markets"
        value={count(totals.settledMarkets)}
        note={`settled, of ${count(totals.markets)} made`}
      />
    </dl>
  );
}

function RaceRows({ races }: { races: StatsRace[] }) {
  return (
    <div role="table" aria-labelledby="stats-races-heading">
      <div role="rowgroup">
        <div role="row" className={`${RACE_ROW} border-b border-line py-2 text-[13px] text-muted max-md:sr-only`}>
          <span role="columnheader">Race</span>
          <span role="columnheader">Status</span>
          <span role="columnheader" className="md:text-right">
            Players
          </span>
          <span role="columnheader" className="md:text-right">
            Trades
          </span>
          <span role="columnheader" className="md:text-right">
            Volume (chips)
          </span>
          <span role="columnheader" className="md:text-right">
            Markets settled
          </span>
          <span role="columnheader">
            <span className="sr-only">Explorer</span>
          </span>
        </div>
      </div>
      <div role="rowgroup">
        {races.map((race) => (
          <div key={race.address} role="row" className={`${RACE_ROW} border-b border-line py-3`}>
            <span role="cell">
              <Link href={`/league/${race.address}`} className="inline-flex min-h-11 items-center text-[17px] font-bold text-ink no-underline hover:text-course hover:underline">
                {race.name}
              </Link>
            </span>
            <span role="cell" className="max-md:justify-self-end">
              <RaceStatusLabel stage={race.stage} label={race.label} />
            </span>
            <span role="cell" className="num md:text-right">
              <span className="text-muted md:hidden">Players </span>
              {count(race.players)}
            </span>
            <span role="cell" className="num md:text-right">
              <span className="text-muted md:hidden">Trades </span>
              {count(race.trades)}
            </span>
            <span role="cell" className="num md:text-right">
              <span className="text-muted md:hidden">Volume </span>
              {chips(race.volume)}
            </span>
            <span role="cell" className="num md:text-right">
              <span className="text-muted md:hidden">Markets </span>
              {race.markets === 0 ? "none" : `${race.settledMarkets} of ${race.markets}`}
            </span>
            <span role="cell" className="justify-self-end">
              <a
                href={explorerUrl(race.address)}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`${race.name} account on Solana Explorer`}
                className={linkClass}
              >
                Explorer
              </a>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function resultText(winner: SettledMarket["winner"]): string {
  if (winner === "YES") return "YES won: the runner survived";
  if (winner === "NO") return "NO won: the runner was out";
  return "Settled";
}

function SettledRows({ settled }: { settled: SettledMarket[] }) {
  return (
    <div role="table" aria-labelledby="stats-markets-heading">
      <div role="rowgroup">
        <div role="row" className={`${SETTLED_ROW} border-b border-line py-2 text-[13px] text-muted max-md:sr-only`}>
          <span role="columnheader">Race</span>
          <span role="columnheader">Runner</span>
          <span role="columnheader">Result</span>
          <span role="columnheader">
            <span className="sr-only">Explorer</span>
          </span>
        </div>
      </div>
      <div role="rowgroup">
        {settled.map((m) => (
          <div key={m.market} role="row" className={`${SETTLED_ROW} border-b border-line py-3`}>
            <span role="cell">
              <Link href={`/league/${m.league}`} className="inline-flex min-h-11 items-center font-bold text-ink no-underline hover:text-course hover:underline">
                {m.leagueName}
              </Link>
            </span>
            <span role="cell" className="num max-md:justify-self-end">
              <a
                href={explorerUrl(m.runner)}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Runner ${shortAddress(m.runner)} of ${m.leagueName} on Solana Explorer`}
                className={linkClass}
              >
                {shortAddress(m.runner)}
              </a>
            </span>
            <span role="cell" className="max-md:col-span-2 max-md:row-start-3">
              <span className={m.winner === "YES" ? "font-semibold text-long" : m.winner === "NO" ? "font-semibold text-short" : ""}>{resultText(m.winner)}</span>
            </span>
            <span role="cell" className="justify-self-end max-md:col-start-2 max-md:row-start-1">
              <a
                href={explorerUrl(m.market)}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Market of runner ${shortAddress(m.runner)} in ${m.leagueName} on Solana Explorer`}
                className={linkClass}
              >
                Market
              </a>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

const PROOF: { label: string; address: string }[] = [
  { label: "Perpathon program", address: PROGRAM_ID.toBase58() },
  { label: "pm-AMM program", address: PM_AMM_PROGRAM_ID.toBase58() },
  { label: "Test USDC mint", address: MINT.toBase58() },
];

/** The stats page: totals over every race, a row per race and the settled survival markets, all read from the chain. */
export function StatsView() {
  const { stats, error } = useStats();
  const failed = stats === null && error !== null;

  return (
    <main className="mx-auto flex w-full max-w-[1360px] flex-col gap-10 px-4 pb-14 pt-8 sm:px-8 sm:pt-12">
      <header>
        <h1 className="m-0 font-display text-[56px] font-extrabold leading-[0.9] tracking-[-0.01em] sm:text-[88px]">Stats</h1>
        <p className="mb-0 mt-[18px] max-w-[640px] text-lg text-body">
          Everything is read from Solana devnet, nothing is stored anywhere else. The numbers refresh every {STATS_POLL_MS / 1000} seconds.
        </p>
      </header>

      {stats === null ? (
        <p role="status" className="m-0 rounded-[14px] bg-panel px-6 py-5 text-body">
          {failed ? "Stats could not be loaded. We will keep trying." : "Loading stats"}
        </p>
      ) : (
        <>
          {error && (
            <p role="status" className="m-0 text-sm text-short">
              The last refresh failed, so these numbers may be a little old. We will keep trying.
            </p>
          )}
          <Totals stats={stats} />

          <section aria-labelledby="stats-races-heading" className="rounded-[14px] bg-panel pb-2 pt-[22px]">
            <h2 id="stats-races-heading" className="m-0 mb-3 px-4 font-display text-[40px] font-bold leading-tight md:px-6">
              Races
            </h2>
            {stats.races.length === 0 ? (
              <p className="m-0 px-4 pb-4 text-body md:px-6">No races yet.</p>
            ) : (
              <RaceRows races={stats.races} />
            )}
          </section>

          <section aria-labelledby="stats-markets-heading" className="rounded-[14px] bg-panel pb-2 pt-[22px]">
            <h2 id="stats-markets-heading" className="m-0 mb-3 px-4 font-display text-[40px] font-bold leading-tight md:px-6">
              Settled survival markets
            </h2>
            {stats.settled.length === 0 ? (
              <p className="m-0 px-4 pb-4 text-body md:px-6">No survival market has settled yet. They settle by themselves when a race ends.</p>
            ) : (
              <SettledRows settled={stats.settled} />
            )}
          </section>
        </>
      )}

      <section aria-labelledby="stats-proof-heading">
        <h2 id="stats-proof-heading" className="m-0 mb-2 font-display text-[28px] font-bold leading-tight">
          On-chain addresses
        </h2>
        <ul className="m-0 flex list-none flex-wrap gap-x-8 gap-y-1 p-0 text-[15px]">
          {PROOF.map((item) => (
            <li key={item.address}>
              <a
                href={explorerUrl(item.address)}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`${item.label} ${item.address} on Solana Explorer`}
                className={linkClass}
              >
                {item.label} <span className="num ml-2 text-muted">{shortAddress(item.address)}</span>
              </a>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
