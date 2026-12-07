"use client";

import { claimIx, formatUsdc, type LeagueView } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import type { PublicKey } from "@solana/web3.js";
import { useId, useState } from "react";
import { sendTx, toUserFacing } from "@/lib/tx";
import { BUSY_LABEL, type Busy } from "./busy";
import { panelButton } from "./JoinPanel";

/**
 * A cancelled race: "This race was cancelled. Claim your 10 test USDC back." For a runner who has not been refunded, the
 * button sends `claim` (the program refunds the buy-in of a cancelled league).
 */
export function CancelledPanel({ address, league, onChanged }: { address: PublicKey; league: LeagueView; onChanged: () => void }) {
  const headingId = useId();
  const wallet = useWallet();
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [claimed, setClaimed] = useState(false);

  const slot = wallet.publicKey ? league.players.find((p) => p.owner.equals(wallet.publicKey!)) : undefined;
  const amount = `${formatUsdc(league.buyIn)} test USDC`;

  const claim = async () => {
    if (!wallet.publicKey) return;
    setBusy("preparing");
    setError(null);
    try {
      await sendTx([claimIx({ player: wallet.publicKey, league: address })], { wallet, connection, onStatus: setBusy });
      setClaimed(true);
      onChanged();
    } catch (e) {
      setError(toUserFacing(e).message);
    } finally {
      setBusy(null);
    }
  };

  let action;
  if (!wallet.publicKey) {
    action = (
      <button type="button" className={`${panelButton} border border-rule bg-raised text-ink hover:bg-raised-hover hover:text-ink`} onClick={() => setVisible(true)}>
        Connect a wallet to claim
      </button>
    );
  } else if (!slot) {
    action = <p className="m-0 text-body">You did not join this race, so there is nothing to claim.</p>;
  } else if (slot.claimed || claimed) {
    action = <p className="m-0 font-semibold text-long">You have already claimed your {amount} back.</p>;
  } else {
    action = (
      <button
        type="button"
        disabled={busy !== null}
        aria-busy={busy !== null}
        className={`${panelButton} bg-course text-onaccent hover:bg-finish hover:text-onaccent`}
        onClick={claim}
      >
        {busy ? BUSY_LABEL[busy] : `Claim ${amount}`}
      </button>
    );
  }

  return (
    <section aria-labelledby={headingId} className="area-crank rounded-2xl border border-line bg-panel p-5 sm:max-w-[560px]">
      <h2 id={headingId} className="sr-only">
        Refund
      </h2>
      <p className="mb-4 mt-0 text-lg text-body">
        <strong className="text-ink">This race was cancelled.</strong> Claim your {amount} back.
      </p>
      {action}
      {error && (
        <p role="alert" className="mb-0 mt-3 font-semibold text-short">
          {error}
        </p>
      )}
    </section>
  );
}
