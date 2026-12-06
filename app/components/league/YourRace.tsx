"use client";

import { MARKETS, tradeIxs, type Market, type SlotView } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { PublicKey } from "@solana/web3.js";
import { useId, useState } from "react";
import type { ChainClock } from "@/lib/hooks/useChainClock";
import { formatChips, formatPrice, formatSize, signed } from "@/lib/league";
import type { Marks, RankedRow } from "@/lib/race";
import { sendPriced, toUserFacing } from "@/lib/tx";
import { BUSY_LABEL, type Busy } from "./busy";

const E6 = 1_000_000n;

/**
 * The runner's own standing: bib, rank and chips, and each open position with its unrealised PnL and a Close button
 * (a trade for the opposite size, sent through `sendPriced` on the default price window).
 */
export function YourRace({
  address,
  slot,
  row,
  rankedCount,
  marks,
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
        <span aria-hidden="true" className="num rounded-lg bg-finish px-3 py-1.5 font-display text-[44px] font-extrabold leading-none">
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
      {row.liquidatable && <p className="mb-3 mt-0 rounded-lg bg-[#FDF3F2] px-2.5 py-2 text-[13px] font-semibold text-short">You are under the margin. Anyone can liquidate you now.</p>}
      {open.length === 0 ? (
        <p className="m-0 text-body">No open positions yet.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {open.map((market) => {
            const { size, entry } = slot.positions[market];
            const side = size > 0n ? "long" : "short";
            const pnl = marks ? ((size * (marks[market] - entry)) / E6) : null;
            return (
              <li key={market} className="flex items-center gap-2.5 border-t border-line pt-2">
                <span className="num flex-1">{`${market} ${side} ${formatSize(Math.abs(Number(size)) / 1e6)} at ${formatPrice(Number(entry) / 1e6)}`}</span>
                {pnl !== null && <span className={`num font-semibold ${pnl >= 0n ? "text-long" : "text-short"}`}>{signed(Number(pnl) / 1e6)}</span>}
                <button
                  type="button"
                  aria-label={`Close ${market} ${side}`}
                  disabled={busy !== null}
                  aria-busy={busy?.market === market}
                  className="min-h-9 rounded-md border-[1.5px] border-[#D5DBEA] bg-panel px-2.5 font-semibold text-ink hover:bg-ground disabled:opacity-60"
                  onClick={() => close(market)}
                >
                  {busy?.market === market ? BUSY_LABEL[busy.status] : "Close"}
                </button>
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
