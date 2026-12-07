"use client";

import { formatUsdc, joinIx } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import Link from "next/link";
import { useId, useState } from "react";
import { LOW_SOL_LAMPORTS, type Funds } from "@/lib/hooks/useFunds";
import { formatCountdown, formatInterval, hasJoined, MAX_FEATURED, MAX_PLAYERS, raceBib, raceName, raceStatus, type LeagueEntry } from "@/lib/races";
import { sendTx, toUserFacing, type TxStatus } from "@/lib/tx";
import { SOL_FAUCET_URL } from "./GetStarted";

export type JoinState = "connect" | "joined" | "checking" | "need-usdc" | "need-sol" | "ready";

/** What the join button should be, from the wallet and what it holds. Order matters: no wallet, already in, no test USDC, no SOL. */
export function joinState(args: { connected: boolean; joined: boolean; buyIn: bigint; funds: Funds }): JoinState {
  const { connected, joined, buyIn, funds } = args;
  if (!connected) return "connect";
  if (joined) return "joined";
  if (funds.usdc === null && !funds.usdcFailed) return "checking";
  if (funds.usdc !== null && funds.usdc < buyIn) return "need-usdc";
  if (funds.lamports !== null && funds.lamports < LOW_SOL_LAMPORTS) return "need-sol";
  return "ready";
}

const BUSY_LABEL: Record<TxStatus | "preparing", string> = {
  preparing: "Preparing",
  pricing: "Preparing",
  signing: "Approve in your wallet",
  sending: "Sending",
  confirming: "Confirming",
};

const wide = "inline-flex min-h-12 w-full items-center justify-center rounded-full px-4 py-3.5 text-base font-bold no-underline";
const dark = `${wide} border border-rule bg-raised text-ink hover:bg-raised-hover hover:text-ink disabled:opacity-60`;
const outlined = `${wide} border border-rule bg-panel text-ink hover:bg-raised hover:text-ink`;
/** The card's two button styles, for the spotlight card beside it. */
export { dark as cardDark, outlined as cardOutlined };

/**
 * The yellow-topped card for the nearest open race: its countdown and terms, and one button whose meaning follows the
 * wallet: connect, get test USDC, get SOL, or join (an unpriced `join_league`). `entry` is `null` when no race is open.
 */
export function NextRaceCard({
  entry,
  loading,
  nowSecs,
  funds,
  onChanged,
  onCreate,
}: {
  entry: LeagueEntry | null;
  loading: boolean;
  nowSecs: number;
  funds: Funds;
  /** Called after a join landed, so the page reads the leagues again. */
  onChanged: () => void;
  onCreate: () => void;
}) {
  const headingId = useId();
  const wallet = useWallet();
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();
  const [busy, setBusy] = useState<TxStatus | "preparing" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [justJoined, setJustJoined] = useState<string | null>(null);

  if (!entry) {
    return (
      <article aria-labelledby={headingId} className="w-full max-w-[440px] flex-[1_1_360px] overflow-hidden rounded-2xl border border-line bg-panel">
        <div className="border-b border-line bg-course/10 px-[22px] py-3.5">
          <h2 id={headingId} className="m-0 text-xs font-semibold uppercase tracking-[0.16em] text-course">
            {loading ? "Next race" : "No race is open"}
          </h2>
        </div>
        <div className="px-[22px] pb-[22px] pt-5">
          <p className="mb-4 mt-0 text-body">
            {loading ? "Loading races" : "No race is open for entry right now. Create one and invite friends: each race takes up to 48 runners."}
          </p>
          {!loading && (
            <button type="button" className={outlined} onClick={onCreate}>
              Create a race
            </button>
          )}
        </div>
      </article>
    );
  }

  const { address, league } = entry;
  const name = raceName(league);
  const status = raceStatus(league, nowSecs);
  const countdown = formatCountdown(status.secsToStart ?? 0);
  const buyIn = `${formatUsdc(league.buyIn)} test USDC`;
  const joined = hasJoined(league, wallet.publicKey) || justJoined === address.toBase58();
  const state = joinState({ connected: !!wallet.publicKey, joined, buyIn: league.buyIn, funds });
  const lowSol = funds.lamports !== null && funds.lamports < LOW_SOL_LAMPORTS;

  const join = async () => {
    if (!wallet.publicKey) return;
    setBusy("preparing");
    setError(null);
    try {
      await sendTx([joinIx({ player: wallet.publicKey, league: address })], { wallet, connection, onStatus: setBusy });
      setJustJoined(address.toBase58());
      void funds.refresh();
      onChanged();
    } catch (e) {
      setError(toUserFacing(e).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <article aria-labelledby={headingId} className="w-full max-w-[440px] flex-[1_1_360px] overflow-hidden rounded-2xl border border-line bg-panel">
      <div className="flex items-center justify-between gap-3 border-b border-line bg-course/10 px-[22px] py-3.5">
        <h2 id={headingId} className="m-0 text-xs font-semibold uppercase tracking-[0.16em] text-course">
          Next race: {name}
        </h2>
        <span className="num font-mono text-[20px] font-semibold leading-none text-body">{raceBib(league)}</span>
      </div>
      <div className="px-[22px] pb-[22px] pt-5">
        <p className="m-0 font-semibold text-body">Starts in</p>
        <p
          role="timer"
          className={`num mb-3.5 mt-0 font-mono font-semibold leading-[0.9] text-course ${
            countdown.length > 5 ? "text-[44px] sm:text-[64px]" : "text-[72px] sm:text-[96px]"
          }`}
        >
          {countdown}
        </p>
        <dl className="num mb-[18px] mt-0 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5">
          <dt className="text-muted">Runners in</dt>
          <dd className="m-0 text-right font-semibold">
            {league.playerCount} of {MAX_PLAYERS}
          </dd>
          <dt className="text-muted">Buy-in</dt>
          <dd className="m-0 text-right font-semibold">{buyIn}</dd>
          <dt className="text-muted">Checkpoints</dt>
          <dd className="m-0 text-right font-semibold">
            {league.numCheckpoints}, every {formatInterval(league.checkpointInterval)}
          </dd>
          <dt className="text-muted">Survival markets</dt>
          <dd className="m-0 text-right font-semibold">Up to {MAX_FEATURED} runners</dd>
        </dl>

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
          <a href="#get-started" className={dark}>
            Get test USDC first
          </a>
        )}
        {state === "need-sol" && (
          <a href={SOL_FAUCET_URL} target="_blank" rel="noopener noreferrer" className={dark}>
            Get devnet SOL first
          </a>
        )}
        {state === "ready" && (
          <button type="button" disabled={busy !== null} aria-busy={busy !== null} className={dark} onClick={join}>
            {busy ? BUSY_LABEL[busy] : `Join for ${buyIn}`}
          </button>
        )}
        {state === "joined" && (
          <div className="text-center">
            <p className="mb-3 mt-0 font-bold text-long">You are in this race</p>
            <Link href={`/league/${address.toBase58()}`} className={outlined}>
              Watch the race
            </Link>
          </div>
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
      </div>
    </article>
  );
}
