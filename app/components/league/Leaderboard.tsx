"use client";

import type { LeagueView } from "@perpathon/client";
import type { PublicKey } from "@solana/web3.js";
import { Fragment, useId, useState } from "react";
import { shortAddress } from "@/components/WalletButton";
import { formatChips, nextCheckpointTs, signed } from "@/lib/league";
import { ACTIVE_STAGE_NOTIONAL_E6, type RankedRow } from "@/lib/race";
import { formatCountdown } from "@/lib/races";

const ACTIVE_CHIPS = Number(ACTIVE_STAGE_NOTIONAL_E6 / 1_000_000n);

const th = "whitespace-nowrap px-3 py-2 text-[13px] font-normal text-muted first:pl-6 last:pr-6";
const left = `${th} text-left`;
const right = `${th} text-right`;
const td = "px-3 py-[9px] align-middle first:pl-6 last:pr-6";

/** What the Status column says for a row, from what `rankSlots` decided. Nothing here re-ranks. */
function statusText(row: RankedRow, league: LeagueView): { text: string; tone: string } {
  const slot = league.players[row.slot];
  switch (row.status) {
    case "survivor":
      return { text: "Survivor", tone: "text-long" };
    case "out":
      return slot?.status === "LIQUIDATED"
        ? { text: `Liquidated in stage ${slot.outAtCheckpoint + 1}`, tone: "text-muted" }
        : { text: `Cut at checkpoint ${(slot?.outAtCheckpoint ?? 0) + 1}`, tone: "text-muted" };
    case "idle":
      return { text: `Trade ${formatChips(Math.max(0, Math.ceil(ACTIVE_CHIPS - row.stageVolume)))} more`, tone: "text-[#7A4B00]" };
    case "below":
      return row.liquidatable ? { text: "Can be liquidated", tone: "text-short" } : { text: "Below the cut", tone: "text-short" };
    default:
      return { text: "Safe", tone: "text-body" };
  }
}

/**
 * The race table. Rows come from `rankSlots` in the program's order and are shown as they are; the dashed cut line is
 * the row that has `cutBefore`. In registration it is just the list of who joined.
 */
export function Leaderboard({ rows, league, me, nowSecs }: { rows: RankedRow[]; league: LeagueView; me: PublicKey | null; nowSecs: number }) {
  const headingId = useId();
  const registering = league.status === "REGISTRATION";
  const [showOut, setShowOut] = useState(league.status === "FINISHED");
  const outCount = rows.filter((r) => r.status === "out").length;
  const visible = rows.filter((r) => r.status !== "out" || showOut);
  const isMe = (row: RankedRow) => !!me && row.owner.equals(me);

  const deadline = nextCheckpointTs(league);
  const lineWhen = nowSecs >= deadline ? "this checkpoint" : formatCountdown(deadline - nowSecs);
  const columns = registering ? 2 : 7;

  return (
    <section aria-labelledby={headingId} className="area-board min-w-0 rounded-2xl bg-panel pb-3 pt-[22px]">
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-6 pb-3.5">
        <h2 id={headingId} className="m-0 font-display text-[34px] font-bold">
          {registering ? "Registered runners" : "Leaderboard"}
        </h2>
        <p className="m-0 text-[13px] text-muted">
          {registering
            ? `${league.playerCount} joined so far. Everyone starts with 10,000 chips.`
            : league.status === "LIVE"
              ? `You count as active once you trade ${formatChips(ACTIVE_CHIPS)} chips in a stage. Idle runners go first.`
              : "Final standings, by chips."}
        </p>
      </div>
      <div role="region" aria-label={registering ? "Registered runners table" : "Leaderboard table"} tabIndex={0} className="overflow-x-auto">
        <table aria-labelledby={headingId} className={`num w-full border-collapse ${registering ? "" : "min-w-[820px]"}`}>
          <thead>
            <tr className="border-b border-line">
              {!registering && <th scope="col" className={left}>Rank</th>}
              <th scope="col" className={left}>Bib</th>
              <th scope="col" className={left}>Trader</th>
              {!registering && (
                <>
                  <th scope="col" className={right}>Chips</th>
                  <th scope="col" className={right}>Since start</th>
                  <th scope="col" className={left}>Stage volume</th>
                  <th scope="col" className={left}>Status</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {visible.map((row) => {
              const mine = isMe(row);
              const status = statusText(row, league);
              const tint = mine ? "bg-[#FFF4CC] font-semibold" : row.wouldCut ? "bg-[#FDF3F2]" : "";
              const owner = `${shortAddress(row.owner.toBase58())}${mine ? " (you)" : ""}`;
              return (
                <Fragment key={row.slot}>
                  {row.cutBefore && (
                  <tr>
                    <td colSpan={columns} className="border-t-[3px] border-dashed border-short px-6 py-1.5 text-[13px] font-bold text-short">
                      Cut line. Below it at {lineWhen}, you are out.
                    </td>
                  </tr>
                  )}
                <tr aria-current={mine ? "true" : undefined} className={`border-b border-[#EEF1F7] ${tint}`}>
                  {registering ? (
                    <>
                      <td className={`${td} font-display text-xl font-bold`}>{row.bib}</td>
                      <td className={td}>{owner}</td>
                    </>
                  ) : (
                    <>
                      <td className={`${td} font-bold`}>{row.status === "out" ? "–" : row.rank}</td>
                      <td className={`${td} font-display text-xl font-bold`}>{row.bib}</td>
                      <td className={td}>{owner}</td>
                      <td className={`${td} text-right font-semibold`}>{formatChips(row.chips)}</td>
                      <td className={`${td} text-right font-semibold ${row.changePct >= 0 ? "text-long" : "text-short"}`}>{signed(row.changePct)}%</td>
                      <td className={td}>
                        {row.status === "out" || row.status === "survivor" ? (
                          <span className="text-muted">{"–"}</span>
                        ) : (
                          <span className="flex items-center gap-2">
                            <span aria-hidden="true" className="h-2 min-w-[80px] flex-1 overflow-hidden rounded bg-[#E6EAF4]">
                              <span
                                className={`block h-full ${row.active ? "bg-course" : "bg-finish"}`}
                                style={{ width: `${Math.min(100, (row.stageVolume / ACTIVE_CHIPS) * 100)}%` }}
                              />
                            </span>
                            <span className="min-w-[46px] text-right text-[13px]">{formatChips(row.stageVolume)}</span>
                          </span>
                        )}
                      </td>
                      <td className={`${td} whitespace-nowrap text-[13px] font-semibold ${status.tone}`}>{status.text}</td>
                    </>
                  )}
                </tr>
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {outCount > 0 && !registering && (
        <p className="mx-6 mb-0 mt-2.5 text-[13px] text-muted">
          {outCount} {outCount === 1 ? "runner is" : "runners are"} {league.status === "LIVE" ? "already " : ""}out.{" "}
          <button type="button" aria-expanded={showOut} className="font-semibold text-course underline" onClick={() => setShowOut((v) => !v)}>
            {showOut ? "Hide them" : "Show them"}
          </button>
        </p>
      )}
    </section>
  );
}
