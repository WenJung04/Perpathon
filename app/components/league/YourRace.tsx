"use client";

import { MARKETS, tradeIxs, type Market, type SlotView } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { PublicKey } from "@solana/web3.js";
import { useId, useState } from "react";
import type { ChainClock } from "@/lib/hooks/useChainClock";
import { formatChips, formatPrice, formatSize, signed } from "@/lib/league";
import { equityOf, liquidationPrice, notionalOf, type Marks, type RankedRow } from "@/lib/race";
import { sendPriced, toUserFacing } from "@/lib/tx";
import { BUSY_LABEL, type Busy } from "./busy";

const E6 = 1_000_000n;

/** A percentage for a distance: one decimal under 100%, whole numbers above. */
const percentLabel = (pct: number) => formatChips(pct, Math.abs(pct) >= 100 ? 0 : 1);
/** How close the liquidation price is, as a colour: red under 5%, gold under 15%. */
function riskTone(awayPct: number): { text: string; bar: string } {
  if (awayPct < 5) return { text: "text-short", bar: "bg-short" };
  if (awayPct < 15) return { text: "text-finish", bar: "bg-finish" };
  return { text: "text-body", bar: "bg-long" };
}

/**
 * The runner's own standing: bib, rank and chips, and each open position with its unrealised PnL, where it stands against the
 * liquidation price, and a Close button (a trade for the opposite size, sent through `sendPriced` on the default price window).
 */
export function YourRace({
  address,
  slot,
  row,
  rankedCount,
  marks,
  maintBps,
  clock,
  onChanged,
}: {
  address: PublicKey;
  slot: SlotView;
  /** The runner's row from `rankSlots`. */
  row: RankedRow;
  /** How many runners are ranked (the "of N" in "Rank 8 of 16"). */
  rankedCount: number;
  marks: Marks | null;
  /** The league's maintenance margin, in basis points of notional: under it the runner can be liquidated. */
  maintBps: number;
  clock: ChainClock;
  onChanged: () => void;
}) {
  const headingId = useId();
  const wallet = useWallet();
  const { connection } = useConnection();
  const [busy, setBusy] = useState<{ market: Market; status: Busy } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const open = MARKETS.filter((m) => slot.positions[m].size !== 0n);

  const close = async (market: Market) => {
    const player = wallet.publicKey;
    if (!player) return;
    const size = slot.positions[market].size;
    setBusy({ market, status: "preparing" });
    setError(null);
    try {
      await sendPriced((update, precedingIxs) => tradeIxs(update, { player, league: address, market, sizeDelta: -size, precedingIxs }), {
        wallet,
        connection,
        clock,
        onStatus: (status) => setBusy({ market, status }),
      });
      onChanged();
    } catch (e) {
      setError(toUserFacing(e).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-labelledby={headingId} className="area-yours rounded-2xl bg-panel p-5">
      <div className="mb-3 flex items-center gap-4">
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
      {marks && open.length > 0 && <ExposureLine slot={slot} marks={marks} maintBps={maintBps} />}
      {row.liquidatable && <p className="mb-3 mt-0 rounded-lg bg-short/10 px-2.5 py-2 text-[13px] font-semibold text-short">You are under the margin. Anyone can liquidate you now.</p>}
      {open.length === 0 ? (
        <p className="m-0 text-body">No open positions yet.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {open.map((market) => {
            const { size, entry } = slot.positions[market];
            const side = size > 0n ? "long" : "short";
            const mark = marks ? marks[market] : null;
            const pnl = mark !== null ? (size * (mark - entry)) / E6 : null;
            const markUsd = mark !== null ? Number(mark) / 1e6 : null;
            // The gain on the position: the price move in the runner's favour, over the price it was opened at.
            const gainPct = mark !== null && entry > 0n ? ((Number(side === "long" ? mark - entry : entry - mark)) / Number(entry)) * 100 : null;
            const liq = marks ? liquidationPrice(slot, market, marks, maintBps) : null;
            const awayPct = liq !== null && markUsd !== null && markUsd > 0 ? ((side === "long" ? markUsd - liq : liq - markUsd) / markUsd) * 100 : null;
            const tone = awayPct !== null ? riskTone(awayPct) : null;
            return (
              <li key={market} className="border-t border-line pt-2">
                <div className="flex items-center gap-2.5">
                  <span className="num flex-1">{`${market} ${side} ${formatSize(Math.abs(Number(size)) / 1e6)} at ${formatPrice(Number(entry) / 1e6)}`}</span>
                  {pnl !== null && <span className={`num font-semibold ${pnl >= 0n ? "text-long" : "text-short"}`}>{signed(Number(pnl) / 1e6)}</span>}
                  <button
                    type="button"
                    aria-label={`Close ${market} ${side}`}
                    disabled={busy !== null}
                    aria-busy={busy?.market === market}
                    className="min-h-9 rounded-md border border-rule bg-panel px-2.5 font-semibold text-ink hover:bg-raised disabled:opacity-60"
                    onClick={() => close(market)}
                  >
                    {busy?.market === market ? BUSY_LABEL[busy.status] : "Close"}
                  </button>
                </div>
                {markUsd !== null && gainPct !== null && (
                  <p className="num m-0 mt-1 text-[13px] text-body">
                    Now {formatPrice(markUsd)}, <span className={gainPct >= 0 ? "text-long" : "text-short"}>{signed(gainPct)}%</span> on the position
                  </p>
                )}
                {marks && (
                  <>
                    <p className={`num m-0 mt-0.5 text-[13px] font-semibold ${tone?.text ?? "text-body"}`}>
                      {liq === null || awayPct === null
                        ? "No liquidation price at this size"
                        : awayPct <= 0
                          ? `Liquidation ${formatPrice(liq)}: you are at it now`
                          : `Liquidation ${formatPrice(liq)}, ${percentLabel(awayPct)}% ${side === "long" ? "below" : "above"} the price now`}
                    </p>
                    {awayPct !== null && tone && (
                      <span aria-hidden="true" className="mt-1.5 block h-1.5 overflow-hidden rounded-[3px] bg-rule">
                        <span className={`block h-full ${tone.bar}`} style={{ width: `${Math.max(3, Math.min(100, (Math.max(awayPct, 0) / 50) * 100))}%` }} />
                      </span>
                    )}
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error && (
        <p role="alert" className="mb-0 mt-3 font-semibold text-short">
          {error}
        </p>
      )}
    </section>
  );
}

/** What the whole book is exposed to: notional against chips, and where the margin line sits. */
function ExposureLine({ slot, marks, maintBps }: { slot: SlotView; marks: Marks; maintBps: number }) {
  const notional = Number(notionalOf(slot, marks)) / 1e6;
  const equity = Number(equityOf(slot, marks)) / 1e6;
  const size = equity > 0 ? `${formatChips(notional)} chips, ${(notional / equity).toFixed(1)}x your chips` : `${formatChips(notional)} chips`;
  return (
    <p className="num mb-3 mt-0 text-[13px] text-body">
      Exposure {size}. Liquidated if your chips fall under {maintBps / 100}% of that.
    </p>
  );
}
