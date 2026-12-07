"use client";

import { formatUsdc, joinIx, type LeagueView } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import type { PublicKey } from "@solana/web3.js";
import { useId, useState } from "react";
import { SOL_FAUCET_URL } from "@/components/lobby/GetStarted";
import { joinState } from "@/components/lobby/NextRaceCard";
import { GET_STARTED_HREF } from "@/components/SiteHeader";
import type { Funds } from "@/lib/hooks/useFunds";
import { LOW_SOL_LAMPORTS } from "@/lib/hooks/useFunds";
import { MAX_PLAYERS } from "@/lib/races";
import { sendTx, toUserFacing } from "@/lib/tx";
import { BUSY_LABEL, type Busy } from "./busy";

export const panelButton =
  "inline-flex min-h-12 w-full items-center justify-center rounded-full px-4 py-3.5 text-base font-bold no-underline disabled:opacity-60";
const primary = `${panelButton} bg-course text-onaccent hover:bg-finish hover:text-onaccent`;
const dark = `${panelButton} border border-rule bg-raised text-ink hover:bg-raised-hover hover:text-ink`;

/**
 * The registration card: "Join for 10 test USDC" (an unpriced `join_league`) for a wallet that can pay, or the step the
 * wallet is missing (connect, test USDC, devnet SOL). Closes with the start time on the chain clock, or when full.
 */
export function JoinPanel({
  address,
  league,
  nowSecs,
  funds,
  onJoined,
}: {
  address: PublicKey;
  league: LeagueView;
  nowSecs: number;
  funds: Funds;
  /** Called after the join landed, so the page reads the race again. */
  onJoined: () => void;
}) {
  const headingId = useId();
  const wallet = useWallet();
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [justJoined, setJustJoined] = useState(false);

  const slot = wallet.publicKey ? league.players.find((p) => p.owner.equals(wallet.publicKey!)) : undefined;
  const joined = !!slot || justJoined;
  const buyIn = `${formatUsdc(league.buyIn)} test USDC`;
  const closed = nowSecs >= league.startTs;
  const full = league.playerCount >= MAX_PLAYERS;
  const state = joinState({ connected: !!wallet.publicKey, joined, buyIn: league.buyIn, funds });
  const lowSol = funds.lamports !== null && funds.lamports < LOW_SOL_LAMPORTS;

  const join = async () => {
    if (!wallet.publicKey) return;
    setBusy("preparing");
    setError(null);
    try {
      await sendTx([joinIx({ player: wallet.publicKey, league: address })], { wallet, connection, onStatus: setBusy });
      setJustJoined(true);
      void funds.refresh();
      onJoined();
    } catch (e) {
      setError(toUserFacing(e).message);
    } finally {
      setBusy(null);
    }
  };

  let body;
  if (joined) {
    body = (
      <>
        <p className="mb-1 mt-0 font-bold text-long">You are in this race</p>
        <p className="m-0 text-body">
          {slot ? `Your bib is ${String(slot.index + 1).padStart(3, "0")}. ` : "Your bib shows up in a moment. "}
          Trading opens when the race starts.
        </p>
      </>
    );
  } else if (closed) {
    body = (
      <>
        <p className="mb-1 mt-0 font-bold">Registration is closed</p>
        <p className="m-0 text-body">The race has reached its start time, so nobody else can join.</p>
      </>
    );
  } else if (full) {
    body = (
      <>
        <p className="mb-1 mt-0 font-bold">This race is full</p>
        <p className="m-0 text-body">All {MAX_PLAYERS} places are taken. You can still watch it and bet on who survives.</p>
      </>
    );
  } else {
    body = (
      <>
        <p className="mb-4 mt-0 text-body">
          {buyIn} buys 10,000 chips. The most you can lose is your buy-in. {league.playerCount} of {MAX_PLAYERS} places are taken.
        </p>
        {state === "connect" && (
          <button type="button" className={dark} onClick={() => setVisible(true)}>
            Connect a wallet to join
          </button>
        )}
        {state === "checking" && (
          <button type="button" disabled className={dark}>
            Checking your balance
          </button>
        )}
        {state === "need-usdc" && (
          <a href={GET_STARTED_HREF} className={dark}>
            Get test USDC first
          </a>
        )}
        {state === "need-sol" && (
          <a href={SOL_FAUCET_URL} target="_blank" rel="noopener noreferrer" className={dark}>
            Get devnet SOL first
          </a>
        )}
        {state === "ready" && (
          <button type="button" disabled={busy !== null} aria-busy={busy !== null} className={primary} onClick={join}>
            {busy ? BUSY_LABEL[busy] : `Join for ${buyIn}`}
          </button>
        )}
        {state === "need-usdc" && lowSol && (
          <p className="mb-0 mt-3 text-sm text-body">
            You also need a little devnet SOL for fees.{" "}
            <a href={SOL_FAUCET_URL} target="_blank" rel="noopener noreferrer" className="font-semibold">
              Get devnet SOL
            </a>
          </p>
        )}
        {error && (
          <p role="alert" className="mb-0 mt-3 font-semibold text-short">
            {error}
          </p>
        )}
      </>
    );
  }

  return (
    <section aria-labelledby={headingId} className="area-primary rounded-2xl border border-line bg-panel p-5">
      <h2 id={headingId} className="m-0 mb-3.5 font-display text-[30px] font-bold">
        Join this race
      </h2>
      {body}
    </section>
  );
}
