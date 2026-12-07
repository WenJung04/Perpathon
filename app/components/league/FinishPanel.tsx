"use client";

import { claimCreatorFeeIx, claimIx, claimWinningsIx, ensureAtaIx, formatSol, formatUsdc, sweepIx, type SlotView } from "@perpathon/client";
import { useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { useId, useState } from "react";
import { shortAddress } from "@/components/WalletButton";
import { useMarketFees, useMarkets } from "@/lib/hooks/useMarkets";
import { formatChips } from "@/lib/league";
import { winningBalance } from "@/lib/markets";
import { creatorFee, distributable, nobodySurvived, owedTo, survivorPayouts } from "@/lib/payouts";
import { BUSY_LABEL } from "./busy";
import { panelButton } from "./JoinPanel";
import type { FinishSlotProps } from "./slots";
import { useSend } from "./useSend";

const bibOf = (index: number) => String(index + 1).padStart(3, "0");
const solid = `${panelButton} bg-course text-onaccent hover:bg-finish hover:text-onaccent`;
const dark = `${panelButton} border border-rule bg-raised text-ink hover:bg-raised-hover hover:text-ink`;
const quiet = `${panelButton} border border-rule bg-panel text-ink hover:bg-raised`;

/** Why a runner has nothing to claim. */
function nothingText(slot: SlotView): string {
  if (slot.status === "LIQUIDATED") return `You were liquidated in stage ${slot.outAtCheckpoint + 1}, so there is nothing to claim.`;
  if (slot.status === "CUT") return `You were cut at checkpoint ${slot.outAtCheckpoint + 1}, so there is nothing to claim.`;
  return "Your share rounds down to nothing, so there is nothing to claim.";
}

/**
 * The finish card (FINISHED races only): what each survivor is paid, "Claim N test USDC" for the connected wallet's own payout
 * (a survivor's, or an equal share when nobody survived), "Claim winnings" for a spectator who holds the winning side of a
 * settled market, and, for the league's creator, "Claim fee" and "Sweep". Each button shows only to the wallet it is for,
 * and each sends the client package's builder for it.
 */
export function FinishPanel({ address, league, me, onChanged, funds }: FinishSlotProps) {
  const headingId = useId();
  const { setVisible } = useWalletModal();
  const { publicKey } = useWallet();
  const isCreator = !!publicKey && publicKey.equals(league.creator);
  const { entries, refresh: refreshMarkets } = useMarkets(league);
  const { fees, refresh: refreshFees } = useMarketFees(address, isCreator);
  const send = useSend(() => {
    void funds.refresh();
    void refreshMarkets();
    void refreshFees();
    onChanged();
  });
  const wallet = publicKey;
  const [done, setDone] = useState<Record<string, true>>({});

  const pool = distributable(league.pot, league.creatorFeeBps);
  const fee = creatorFee(league.pot, league.creatorFeeBps);
  const payouts = survivorPayouts(league);
  const equal = nobodySurvived(league);
  const owed = me ? owedTo(league, me) : 0n;
  const claimed = !!me && (me.claimed || done.claim === true);
  const feeClaimed = league.creatorFeeClaimed || done.fee === true;

  const act = async (id: string, build: () => Parameters<typeof send.run>[1], before?: Parameters<typeof send.run>[2]) => {
    if (!(await send.run(id, build(), before))) return;
    setDone((d) => ({ ...d, [id]: true }));
  };
  const label = (id: string, text: string) => (send.busy?.id === id ? BUSY_LABEL[send.busy.status] : text);
  const failed = (id: string) =>
    send.error?.id === id && (
      <p role="alert" className="mb-0 mt-2 font-semibold text-short">
        {send.error.message}
      </p>
    );

  // ---- the connected wallet's own payout ----
  let yours;
  if (!wallet) {
    yours = (
      <button type="button" className={dark} onClick={() => setVisible(true)}>
        Connect a wallet to claim
      </button>
    );
  } else if (me && owed > 0n && claimed) {
    yours = <p className="m-0 font-semibold text-long">You claimed your {formatUsdc(owed)} test USDC.</p>;
  } else if (me && owed > 0n) {
    yours = (
      <>
        <button
          type="button"
          disabled={send.busy !== null}
          aria-busy={send.busy?.id === "claim"}
          className={solid}
          onClick={() => act("claim", () => [claimIx({ player: wallet, league: address })])}
        >
          {label("claim", `Claim ${formatUsdc(owed)} test USDC`)}
        </button>
        {failed("claim")}
      </>
    );
  } else if (me) {
    yours = <p className="m-0 text-body">{nothingText(me)}</p>;
  }

  // ---- spectator winnings: settled markets where the wallet holds the winning side ----
  const winnings = (entries ?? []).flatMap((e) => {
    const amount = e.pool ? winningBalance(e.pool, e.yes, e.no) : 0n;
    return e.pool && amount > 0n ? [{ entry: e, pool: e.pool, amount }] : [];
  });

  return (
    <section aria-labelledby={headingId} className="rounded-2xl border border-line bg-panel p-5">
      <h2 id={headingId} className="m-0 mb-1.5 font-display text-[30px] font-bold">
        Race finished
      </h2>
      <p className="mb-4 mt-0 text-body">
        {equal
          ? `Nobody survived, so the ${formatUsdc(pool)} test USDC is shared equally between all ${league.playerCount} runners.`
          : `${payouts.length} ${payouts.length === 1 ? "runner" : "runners"} survived and share ${formatUsdc(pool)} test USDC by final chips.`}
        {fee > 0n && ` The host's fee is ${formatUsdc(fee)} test USDC of the ${formatUsdc(league.pot)} test USDC pot.`}
      </p>

      {yours && <div className="mb-4">{yours}</div>}

      {!equal && payouts.length > 0 && (
        <>
          <h3 className="m-0 mb-2 text-base font-bold">Payouts</h3>
          <ol className="m-0 mb-4 flex list-none flex-col gap-2 p-0">
            {payouts.map(({ slot, amount }) => (
              <li key={slot.index} className="grid grid-cols-[48px_minmax(0,1fr)_auto] items-baseline gap-x-3 border-t border-line pt-2 first:border-t-0 first:pt-0">
                <span className="num font-mono text-[22px] font-bold">{bibOf(slot.index)}</span>
                <span className="num min-w-0 truncate text-sm">
                  {shortAddress(slot.owner.toBase58())}
                  {me && me.index === slot.index ? " (you)" : ""}
                  <span className="block text-[13px] text-muted">{formatChips(Number(slot.finalEquity) / 1e6)} chips</span>
                </span>
                <span className="num text-right font-semibold text-long">{formatUsdc(amount)} test USDC</span>
              </li>
            ))}
          </ol>
        </>
      )}

      {winnings.length > 0 && (
        <>
          <h3 className="m-0 mb-2 text-base font-bold">Your winnings</h3>
          <ul className="m-0 mb-4 flex list-none flex-col gap-3 p-0">
            {winnings.map(({ entry, pool: market, amount }) => {
              const id = `winnings:${entry.slot}`;
              const bib = bibOf(entry.slot);
              return (
                <li key={entry.slot}>
                  <p className="num m-0 mb-1.5 text-sm">
                    Runner {bib}: {market.winner} won, you hold {formatUsdc(amount)} {market.winner}
                  </p>
                  <button
                    type="button"
                    disabled={send.busy !== null || !wallet}
                    aria-busy={send.busy?.id === id}
                    aria-label={`Claim winnings on runner ${bib}`}
                    className={solid}
                    onClick={() =>
                      act(id, () => [
                        ensureAtaIx(wallet!, wallet!, market.yesMint),
                        ensureAtaIx(wallet!, wallet!, market.noMint),
                        claimWinningsIx({ trader: wallet!, marketId: market.marketId, amount }),
                      ])
                    }
                  >
                    {label(id, `Claim winnings`)}
                  </button>
                  {failed(id)}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {isCreator && wallet && (
        <>
          <h3 className="m-0 mb-2 text-base font-bold">Host</h3>
          <div className="mb-1 flex flex-col gap-3">
            <div>
              {fee === 0n ? (
                <p className="m-0 text-body">This race has no host fee.</p>
              ) : feeClaimed ? (
                <p className="m-0 font-semibold text-long">You claimed the host fee of {formatUsdc(fee)} test USDC.</p>
              ) : (
                <>
                  <p className="num m-0 mb-1.5 text-sm">Host fee: {formatUsdc(fee)} test USDC</p>
                  <button
                    type="button"
                    disabled={send.busy !== null}
                    aria-busy={send.busy?.id === "fee"}
                    className={dark}
                    onClick={() => act("fee", () => [ensureAtaIx(wallet, wallet), claimCreatorFeeIx({ creator: wallet, league: address })])}
                  >
                    {label("fee", "Claim fee")}
                  </button>
                  {failed("fee")}
                </>
              )}
            </div>
            <div>
              {fees === null ? (
                <p className="m-0 text-body">Checking what the markets hold</p>
              ) : done.sweep ? (
                <p className="m-0 font-semibold text-long">You swept the market fees.</p>
              ) : fees.usdc === 0n && fees.lamports === 0 ? (
                <p className="m-0 text-body">Nothing left to sweep from the markets.</p>
              ) : (
                <>
                  <p className="num m-0 mb-1.5 text-sm">
                    Market fees: {formatUsdc(fees.usdc)} test USDC and {formatSol(fees.lamports)} SOL
                  </p>
                  <button
                    type="button"
                    disabled={send.busy !== null}
                    aria-busy={send.busy?.id === "sweep"}
                    className={quiet}
                    onClick={() => act("sweep", () => [ensureAtaIx(wallet, wallet), sweepIx({ creator: wallet, league: address, hasSource: fees.hasSource })])}
                  >
                    {label("sweep", "Sweep")}
                  </button>
                  {failed("sweep")}
                </>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
