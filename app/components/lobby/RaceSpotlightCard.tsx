"use client";

import { formatUsdc } from "@perpathon/client";
import Link from "next/link";
import { useId } from "react";
import { formatChips } from "@/lib/league";
import { raceBib, raceName, topStackChips, type Spotlight } from "@/lib/races";
import { cardDark, cardOutlined } from "./NextRaceCard";

const FIGURE = "num mb-3.5 mt-0 font-mono font-semibold leading-[0.9] text-course text-[48px] sm:text-[60px]";

/**
 * The hero card when no race is open to join: the live race (checkpoint, runners left, pot) or the finished race with the
 * biggest pot (survivors, top stack, pot, trades), each with a way in and the create-a-race button.
 */
export function RaceSpotlightCard({ spotlight, onCreate }: { spotlight: Spotlight; onCreate: () => void }) {
  const headingId = useId();
  const { address, league } = spotlight.entry;
  const live = spotlight.kind === "live";
  const href = `/league/${address.toBase58()}`;
  const count = (status: string) => league.players.filter((p) => p.status === status).length;
  const pot = `${formatUsdc(league.pot)} test USDC`;
  const top = topStackChips(league);

  return (
    <article aria-labelledby={headingId} className="w-full max-w-[440px] flex-[1_1_360px] overflow-hidden rounded-2xl border border-line bg-panel">
      <div className="flex items-center justify-between gap-3 border-b border-line bg-course/10 px-[22px] py-3.5">
        <h2 id={headingId} className="m-0 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.16em] text-course">
          {live && <span aria-hidden="true" className="inline-block size-2.5 rounded-full bg-long motion-safe:animate-pulse" />}
          {live ? "Live now" : "Finished race"}: {raceName(league)}
        </h2>
        <span className="num font-mono text-[20px] font-semibold leading-none text-body">{raceBib(league)}</span>
      </div>
      <div className="px-[22px] pb-[22px] pt-5">
        <p className="m-0 font-semibold text-body">{live ? "Checkpoint" : "Survivors"}</p>
        <p className={FIGURE}>
          {live ? `${Math.min(league.checkpointsDone + 1, league.numCheckpoints)} of ${league.numCheckpoints}` : `${count("SURVIVOR")} of ${league.playerCount}`}
        </p>
        <dl className="num mb-[18px] mt-0 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5">
          {live ? (
            <>
              <dt className="text-muted">Runners left</dt>
              <dd className="m-0 text-right font-semibold">
                {count("ALIVE")} of {league.playerCount}
              </dd>
            </>
          ) : (
            top !== null && (
              <>
                <dt className="text-muted">Top stack</dt>
                <dd className="m-0 text-right font-semibold">{formatChips(top)} chips</dd>
              </>
            )
          )}
          <dt className="text-muted">Pot</dt>
          <dd className="m-0 text-right font-semibold">{pot}</dd>
          {!live && (
            <>
              <dt className="text-muted">Trades</dt>
              <dd className="m-0 text-right font-semibold">{league.tradeCount.toString()}</dd>
            </>
          )}
        </dl>
        <div className="flex flex-col gap-3">
          <Link href={href} className={cardDark}>
            {live ? "Watch the race" : "See the results"}
          </Link>
          <button type="button" className={cardOutlined} onClick={onCreate}>
            Create a race
          </button>
        </div>
      </div>
    </article>
  );
}
