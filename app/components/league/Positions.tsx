"use client";

import { MARKETS, tradeIxs, type Market, type SlotView } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { PublicKey } from "@solana/web3.js";
import { useId, useState } from "react";
import type { ChainClock } from "@/lib/hooks/useChainClock";
import { formatChips, formatPrice, formatSize, signed } from "@/lib/league";
import { liquidationPrice, type Marks } from "@/lib/race";
import { sendPriced, toUserFacing } from "@/lib/tx";
import { BUSY_LABEL, type Busy } from "./busy";

const E6 = 1_000_000n;
const COLUMNS = ["Market", "Size", "Open price", "Current / Liq. price", "PnL", "Action"] as const;

/** A percentage for a distance: one decimal under 100%, whole numbers above. */
const percentLabel = (pct: number) => formatChips(pct, Math.abs(pct) >= 100 ? 0 : 1);
/** How close the liquidation price is, as a colour: red under 5%, gold under 15%. */
const riskTone = (awayPct: number) => (awayPct < 5 ? "text-short" : awayPct < 15 ? "text-finish" : "text-muted");

/**
 * The runner's open positions as a table, the way an exchange shows them: size, open price, the price now with the liquidation
 * price under it, unrealised PnL, and a Close button (a trade for the opposite size, sent through `sendPriced` on the default
 * price window). Under about 620 px of width each row becomes a card (`.positions` in globals.css), so Close never scrolls away.
 */
export function Positions({
  address,
  slot,
  marks,
  maintBps,
  clock,
  onChanged,
}: {
  address: PublicKey;
  slot: SlotView;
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
    <section aria-labelledby={headingId} className="positions rounded-2xl bg-panel p-5">
      <h2 id={headingId} className="m-0 mb-3 text-[17px] font-bold">
        Positions
      </h2>
      {open.length === 0 ? (
        <p className="m-0 text-body">No open positions yet.</p>
      ) : (
        <table className="w-full border-collapse text-left">
          <thead>
            <tr>
              {COLUMNS.map((column) => (
                <th key={column} scope="col" className={`border-b border-line pb-2 pr-3 text-[13px] font-medium text-muted ${column === "Action" ? "pr-0 text-right" : ""}`}>
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {open.map((market) => {
              const { size, entry } = slot.positions[market];
              const side = size > 0n ? "long" : "short";
              const units = Math.abs(Number(size)) / 1e6;
              const mark = marks ? marks[market] : null;
              const markUsd = mark !== null ? Number(mark) / 1e6 : null;
              const pnl = mark !== null ? (size * (mark - entry)) / E6 : null;
              // The gain on the position: the price move in the runner's favour, over the price it was opened at.
              const gainPct = mark !== null && entry > 0n ? (Number(side === "long" ? mark - entry : entry - mark) / Number(entry)) * 100 : null;
              const liq = marks ? liquidationPrice(slot, market, marks, maintBps) : null;
              const awayPct = liq !== null && markUsd !== null && markUsd > 0 ? ((side === "long" ? markUsd - liq : liq - markUsd) / markUsd) * 100 : null;
              return (
                <tr key={market} className="num align-top">
                  <td data-label="Market">
                    <span className="block font-bold text-ink">{market}</span>
                    <span className={`block text-[13px] font-semibold ${side === "long" ? "text-long" : "text-short"}`}>{side === "long" ? "Long" : "Short"}</span>
                  </td>
                  <td data-label="Size">
                    <span className="block text-ink">{`${formatSize(units)} ${market}`}</span>
                    {markUsd !== null && <span className="block text-[13px] text-muted">{`${formatChips(units * markUsd)} chips`}</span>}
                  </td>
                  <td data-label="Open price">
                    <span className="block text-ink">{formatPrice(Number(entry) / 1e6)}</span>
                  </td>
                  <td data-label="Current / Liq. price">
                    <span className="block text-ink">{markUsd !== null ? formatPrice(markUsd) : "–"}</span>
                    {marks && (
                      <span className={`block text-[13px] font-semibold ${awayPct !== null ? riskTone(awayPct) : "text-muted"}`}>
                        {liq === null || awayPct === null
                          ? "Liq. None"
                          : awayPct <= 0
                            ? `Liq. ${formatPrice(liq)}, at it now`
                            : `Liq. ${formatPrice(liq)}, ${percentLabel(awayPct)}% ${side === "long" ? "below" : "above"}`}
                      </span>
                    )}
                  </td>
                  <td data-label="PnL">
                    {pnl !== null && <span className={`block font-semibold ${pnl >= 0n ? "text-long" : "text-short"}`}>{signed(Number(pnl) / 1e6)}</span>}
                    {gainPct !== null && <span className={`block text-[13px] ${gainPct >= 0 ? "text-long" : "text-short"}`}>{signed(gainPct)}%</span>}
                  </td>
                  <td data-label="Action" className="text-right">
                    <button
                      type="button"
                      aria-label={`Close ${market} ${side}`}
                      disabled={busy !== null}
                      aria-busy={busy?.market === market}
                      className="min-h-11 rounded-full border border-rule bg-panel px-4 font-sans font-semibold text-ink hover:bg-raised disabled:opacity-60"
                      onClick={() => close(market)}
                    >
                      {busy?.market === market ? BUSY_LABEL[busy.status] : "Close"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {error && (
        <p role="alert" className="mb-0 mt-3 font-semibold text-short">
          {error}
        </p>
      )}
    </section>
  );
}
