"use client";

import { liquidateIxs, runCheckpointIxs, startLeagueIx, type LeagueView } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import type { PublicKey } from "@solana/web3.js";
import { useId, useState } from "react";
import { shortAddress } from "@/components/WalletButton";
import type { ChainClock } from "@/lib/hooks/useChainClock";
import { nextCheckpointTs } from "@/lib/league";
import type { RankedRow } from "@/lib/race";
import { CRANK_MAX_AGE_US, sendPriced, sendTx, toUserFacing } from "@/lib/tx";
import { BUSY_LABEL, type Busy } from "./busy";

const action = "inline-flex min-h-11 items-center justify-center rounded-full px-4 py-2.5 font-bold disabled:opacity-60";
const solid = `${action} border border-rule bg-raised text-ink hover:bg-raised-hover`;

type Crank = "start" | "checkpoint" | `liquidate:${number}`;

/**
 * What anyone with a wallet can do to move the race on: start it once the start time has passed, run the checkpoint
 * once its deadline has passed, and liquidate a runner who is under the margin. "Passed" is judged on the chain clock
 * (`clock.nowSecs()`), as the program does, and only once that clock has been read. Renders nothing when there is nothing to do.
 *
 * Checkpoints and liquidations carry a Pyth price the program accepts for 5 s, so they use the short window and a
 * second retry (`maxAgeUs: CRANK_MAX_AGE_US`, `retries: 2`): a slow wallet approval can age the price.
 */
export function CrankBar({
  address,
  league,
  rows,
  clock,
  onChanged,
}: {
  address: PublicKey;
  league: LeagueView;
  rows: RankedRow[];
  clock: ChainClock;
  onChanged: () => void;
}) {
  const headingId = useId();
  const wallet = useWallet();
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();
  const [busy, setBusy] = useState<{ crank: Crank; status: Busy } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const nowSecs = clock.nowSecs();
  const deadline = nextCheckpointTs(league);
  const startDue = league.status === "REGISTRATION" && clock.synced && nowSecs >= league.startTs;
  const checkpointDue = league.status === "LIVE" && clock.synced && nowSecs >= deadline;
  const liquidatable = league.status === "LIVE" ? rows.filter((r) => r.liquidatable) : [];
  if (!startDue && !checkpointDue && liquidatable.length === 0) return null;

  const run = async (crank: Crank, send: (player: PublicKey) => Promise<unknown>) => {
    if (!wallet.publicKey) return setVisible(true);
    setBusy({ crank, status: "preparing" });
    setError(null);
    try {
      await send(wallet.publicKey);
      onChanged();
    } catch (e) {
      setError(toUserFacing(e).message);
    } finally {
      setBusy(null);
    }
  };
  const onStatus = (crank: Crank) => (status: Busy) => setBusy({ crank, status });
  const label = (crank: Crank, idle: string) => (busy?.crank === crank ? BUSY_LABEL[busy.status] : idle);

  const start = () =>
    run("start", async () => {
      await sendTx([startLeagueIx({ league: address })], { wallet, connection, onStatus: onStatus("start") });
    });
  const checkpoint = () =>
    run("checkpoint", (player) =>
      sendPriced((update, precedingIxs) => runCheckpointIxs(update, { cranker: player, league: address, precedingIxs }), {
        wallet,
        connection,
        clock,
        maxAgeUs: CRANK_MAX_AGE_US,
        retries: 2,
        notBeforeUs: BigInt(deadline) * 1_000_000n,
        onStatus: onStatus("checkpoint"),
      }),
    );
  const liquidate = (row: RankedRow) =>
    run(`liquidate:${row.slot}`, (player) =>
      sendPriced((update, precedingIxs) => liquidateIxs(update, { cranker: player, league: address, slot: row.slot, precedingIxs }), {
        wallet,
        connection,
        clock,
        maxAgeUs: CRANK_MAX_AGE_US,
        retries: 2,
        onStatus: onStatus(`liquidate:${row.slot}`),
      }),
    );

  return (
    <section aria-labelledby={headingId} className="area-crank rounded-2xl border border-course/50 bg-panel p-5">
      <h2 id={headingId} className="m-0 mb-3 font-display text-[28px] font-bold">
        Anyone can move the race on
      </h2>
      {startDue && (
        <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-2">
          <p className="m-0 flex-1 basis-80 text-body">
            The start time has passed. Start the race for everyone; you only pay the network fee. With fewer than two runners it is
            cancelled and buy-ins can be claimed back.
          </p>
          <button type="button" className={solid} disabled={busy !== null} aria-busy={busy?.crank === "start"} onClick={start}>
            {!wallet.publicKey ? "Connect a wallet to start it" : label("start", "Start the race")}
          </button>
        </div>
      )}
      {checkpointDue && (
        <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-2">
          <p className="m-0 flex-1 basis-80 text-body">
            The checkpoint is due. Run it to cut the runners below the line. Approve right away: the price it uses expires within a few
            seconds.
          </p>
          <button type="button" className={solid} disabled={busy !== null} aria-busy={busy?.crank === "checkpoint"} onClick={checkpoint}>
            {!wallet.publicKey ? "Connect a wallet to run it" : label("checkpoint", "Run checkpoint")}
          </button>
        </div>
      )}
      {liquidatable.length > 0 && (
        <div>
          <p className="mb-2 mt-0 text-body">
            {liquidatable.length === 1 ? "This runner is" : "These runners are"} under the margin. Liquidating takes them out of the race
            now.
          </p>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {liquidatable.map((row) => (
              <li key={row.slot} className="flex items-center gap-4 border-t border-line pt-2">
                <span className="num font-mono text-xl font-bold">{row.bib}</span>
                <span className="num flex-1 text-body">{shortAddress(row.owner.toBase58())}</span>
                <button
                  type="button"
                  aria-label={`Liquidate ${row.bib}`}
                  className="min-h-11 rounded-md border border-rule bg-panel px-3.5 font-bold text-ink hover:bg-raised disabled:opacity-60"
                  disabled={busy !== null}
                  onClick={() => liquidate(row)}
                >
                  {busy?.crank === `liquidate:${row.slot}` ? BUSY_LABEL[busy.status] : "Liquidate"}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && (
        <p role="alert" className="mb-0 mt-3 font-semibold text-short">
          {error}
        </p>
      )}
    </section>
  );
}
