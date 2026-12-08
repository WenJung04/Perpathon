"use client";

import type { SlotView } from "@perpathon/client";
import { useId } from "react";
import { formatChips } from "@/lib/league";
import { equityOf, notionalOf, type Marks, type RankedRow } from "@/lib/race";

/** The runner's own standing: bib, rank and chips, and what the open book is exposed to. The positions have their own table (Positions). */
export function YourRace({
  slot,
  row,
  rankedCount,
  marks,
  maintBps,
}: {
  slot: SlotView;
  /** The runner's row from `rankSlots`. */
  row: RankedRow;
  /** How many runners are ranked (the "of N" in "Rank 8 of 16"). */
  rankedCount: number;
  marks: Marks | null;
  /** The league's maintenance margin, in basis points of notional: under it the runner can be liquidated. */
  maintBps: number;
}) {
  const headingId = useId();
  const hasPositions = Object.values(slot.positions).some((p) => p.size !== 0n);

  return (
    <section aria-labelledby={headingId} className="area-yours rounded-2xl bg-panel p-5">
      <div className="flex items-center gap-4">
        <span aria-hidden="true" className="num rounded-lg bg-course px-3 py-1.5 font-mono text-[40px] font-bold leading-none text-onaccent">
          {row.bib}
        </span>
        <div>
          <h2 id={headingId} className="m-0 text-[17px] font-bold">
            Your race
          </h2>
          <p className="num m-0 text-body">
            Rank {row.rank} of {rankedCount}, {formatChips(row.chips)} chips
          </p>
        </div>
      </div>
      {marks && hasPositions && <ExposureLine slot={slot} marks={marks} maintBps={maintBps} />}
      {row.liquidatable && <p className="mb-0 mt-3 rounded-lg bg-short/10 px-2.5 py-2 text-[13px] font-semibold text-short">You are under the margin. Anyone can liquidate you now.</p>}
    </section>
  );
}

/** What the whole book is exposed to: notional against chips, and where the margin line sits. */
function ExposureLine({ slot, marks, maintBps }: { slot: SlotView; marks: Marks; maintBps: number }) {
  const notional = Number(notionalOf(slot, marks)) / 1e6;
  const equity = Number(equityOf(slot, marks)) / 1e6;
  const size = equity > 0 ? `${formatChips(notional)} chips, ${(notional / equity).toFixed(1)}x your chips` : `${formatChips(notional)} chips`;
  return (
    <p className="num mb-0 mt-3 text-[13px] text-body">
      Exposure {size}. Liquidated if your chips fall under {maintBps / 100}% of that.
    </p>
  );
}
