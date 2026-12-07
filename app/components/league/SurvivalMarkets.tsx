"use client";

import { resolveSpectatorMarketIx, type SlotView } from "@perpathon/client";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { useId, useState, type ReactNode } from "react";
import { shortAddress } from "@/components/WalletButton";
import { formatChips, signed } from "@/lib/league";
import { useMarkets } from "@/lib/hooks/useMarkets";
import { centsLabel, formatApprox, poolPhase, yesPrice, type MarketEntry, type Winner } from "@/lib/markets";
import { formatCountdown } from "@/lib/races";
import { BetDialog } from "./BetDialog";
import { BUSY_LABEL } from "./busy";
import type { MarketsSlotProps } from "./slots";
import { useSend } from "./useSend";

const bibOf = (index: number) => String(index + 1).padStart(3, "0");
const isOut = (slot: SlotView) => slot.status === "CUT" || slot.status === "LIQUIDATED";

const buy = "min-h-11 flex-1 rounded-md px-2 py-1.5 text-[13px] font-semibold disabled:opacity-60";
const buyYes = `${buy} border border-course bg-panel text-course hover:bg-course/10`;
const buyNo = `${buy} border border-rule bg-panel text-ink hover:bg-raised`;

/** The most survival markets a race has (the program's `MAX_FEATURED`): the first runners to join get them. */
const MAX_MARKETS = 8;

/**
 * "Bet on who survives": one pm-AMM market per featured runner (the runners that have a market on the league), with the
 * YES price read from the pool and, while the market is open, "Buy yes" / "Buy no". Once the race is over each market shows
 * the side it settled on, or "Settle" (anyone may) while it has not been settled yet. The pools are read by `useMarkets`
 * (one request every 5 s, shared with the finish panel).
 */
export function SurvivalMarkets({ address, league, rows, nowSecs, funds, me, onChanged }: MarketsSlotProps) {
  const headingId = useId();
  const { setVisible } = useWalletModal();
  const { entries, error, refresh } = useMarkets(league);
  const [bet, setBet] = useState<{ slot: number; side: Winner } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const settle = useSend(() => {
    void refresh();
    onChanged();
  });

  const finished = league.status === "FINISHED";
  const entry = bet ? entries?.find((e) => e.slot === bet.slot) : undefined;
  const rankedCount = rows.filter((r) => r.status !== "out").length;
  /** How the runner is doing in the race itself, for whoever is deciding which way to bet. `null` when there is nothing to say. */
  const standingOf = (index: number): ReactNode => {
    const r = rows.find((x) => x.slot === index);
    if (!r || r.status === "out" || (league.status !== "LIVE" && !finished)) return null;
    const pct = <span className={r.changePct >= 0 ? "text-long" : "text-short"}>{signed(r.changePct)}%</span>;
    if (finished) return <>Finished on {formatChips(r.chips)} chips, {pct}</>;
    const note = r.liquidatable ? "Can be liquidated." : r.status === "below" ? "Below the cut line." : r.status === "idle" ? "Idle, so cut first." : "Safe for now.";
    return (
      <>
        {formatChips(r.chips)} chips, {pct} since the start. Rank {r.rank} of {rankedCount}. {note}
      </>
    );
  };
  const runnerOf = (slot: SlotView) => `${shortAddress(slot.owner.toBase58())}${me && me.index === slot.index ? " (you)" : ""}`;

  const open = (slot: number, side: Winner) => {
    if (!settle.publicKey) {
      setVisible(true);
      return;
    }
    setNotice(null);
    setBet({ slot, side });
  };

  const row = (e: MarketEntry) => {
    const slot = league.players[e.slot];
    if (!slot) return null;
    const bib = bibOf(slot.index);
    const name = runnerOf(slot);
    const pool = e.pool;
    const phase = pool ? poolPhase(pool, nowSecs) : null;
    const price = pool ? yesPrice(pool, nowSecs) : null;
    const standing = standingOf(e.slot);
    const hold = [e.yes > 0n ? `${formatApprox(e.yes)} YES` : null, e.no > 0n ? `${formatApprox(e.no)} NO` : null].filter(Boolean).join(" and ");

    let status: ReactNode = null;
    let actions: ReactNode = null;
    if (!pool) {
      status = "This market could not be read right now.";
    } else if (phase === "resolved") {
      status = (
        <>
          Settled <strong className={pool.winner === "YES" ? "text-long" : "text-short"}>{pool.winner}</strong>
          {pool.winner === "YES" ? ": survived to the finish" : ": did not survive to the finish"}
        </>
      );
    } else if (finished) {
      status = "Not settled yet.";
      if (nowSecs >= pool.endTs) {
        const id = `settle:${e.slot}`;
        actions = (
          <button
            type="button"
            disabled={settle.busy !== null}
            aria-busy={settle.busy?.id === id}
            aria-label={`Settle the market of runner ${bib}`}
            className={buyNo}
            onClick={async () => {
              if (!settle.publicKey) return setVisible(true);
              await settle.run(id, [resolveSpectatorMarketIx({ cranker: settle.publicKey, league: address, slot: e.slot, marketId: pool.marketId })]);
            }}
          >
            {settle.busy?.id === id ? BUSY_LABEL[settle.busy.status] : "Settle"}
          </button>
        );
      } else {
        status = `Not settled yet. It can be settled in ${formatCountdown(pool.endTs - nowSecs)}.`;
      }
    } else if (isOut(slot)) {
      status = "Out of the race, so this market will settle NO.";
    } else if (phase === "unseeded") {
      status = "No liquidity yet, so bets open once the host adds some.";
    } else if (phase === "closed") {
      status = "Betting on this market has closed.";
    } else {
      actions = (
        <>
          <button type="button" aria-label={`Buy yes on runner ${bib}`} className={buyYes} onClick={() => open(e.slot, "YES")}>
            Buy yes
          </button>
          <button type="button" aria-label={`Buy no on runner ${bib}`} className={buyNo} onClick={() => open(e.slot, "NO")}>
            Buy no
          </button>
        </>
      );
    }

    const label = pool?.resolved ? `${name} ${pool.winner === "YES" ? "survived" : "did not survive"}` : `${name} survives`;
    const percent = price === null ? 0 : Math.round(price * 100);
    return (
      <li key={e.slot} className="grid grid-cols-[48px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1">
        <span className="num font-mono text-[22px] font-bold">{bib}</span>
        <span className="min-w-0">
          <span className="num block truncate text-sm">
            {label}
          </span>
          <span aria-hidden="true" className="mt-1 block h-1.5 overflow-hidden rounded-[3px] bg-rule">
            <span className="block h-full bg-course" style={{ width: `${percent}%` }} />
          </span>
        </span>
        <span className="num font-bold">{phase === "resolved" ? (pool?.winner === "YES" ? "Yes" : "No") : `Yes ${centsLabel(price)}`}</span>
        <span />
        <span className="col-span-2 flex flex-col gap-1.5">
          {standing && <span className="num text-[13px] text-body">{standing}</span>}
          {status && <span className="text-[13px] text-body">{status}</span>}
          {hold && <span className="num text-[13px] text-body">You hold {hold}</span>}
          {actions && <span className="flex gap-1.5">{actions}</span>}
          {settle.error?.id === `settle:${e.slot}` && (
            <span role="alert" className="text-[13px] font-semibold text-short">
              {settle.error.message}
            </span>
          )}
        </span>
      </li>
    );
  };

  return (
    <section aria-labelledby={headingId} className="rounded-2xl bg-panel p-5">
      <h2 id={headingId} className="m-0 font-display text-[30px] font-bold">
        Bet on who survives
      </h2>
      <p className="mb-3.5 mt-1 text-[13px] text-muted">Each market settles from the race result on-chain. Nobody can override it.</p>
      {entries === null ? (
        error ? (
          <p role="alert" className="m-0 text-body">
            The markets could not be loaded. We will keep trying.
          </p>
        ) : (
          <p className="m-0 text-body">Loading markets</p>
        )
      ) : entries.length === 0 ? (
        <p className="m-0 text-body">
          {finished
            ? "This race had no survival markets."
            : "No survival markets yet. They open for the first runners once the host has set them up."}
        </p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-3 p-0">{entries.map(row)}</ul>
      )}
      {entries !== null && entries.length > 0 && league.playerCount > MAX_MARKETS && (
        <p className="mb-0 mt-3 text-[13px] text-muted">Only the first {MAX_MARKETS} runners to join have a market.</p>
      )}
      {notice && (
        <p role="status" className="mb-0 mt-3 font-semibold text-long">
          {notice}
        </p>
      )}
      {bet && entry?.pool && league.players[bet.slot] && (
        <BetDialog
          league={address}
          pool={entry.pool}
          side={bet.side}
          runner={runnerOf(league.players[bet.slot]!)}
          bib={bibOf(bet.slot)}
          nowSecs={nowSecs}
          funds={funds}
          onClose={() => setBet(null)}
          onBought={(expected) => {
            setBet(null);
            setNotice(`Bet placed: about ${formatApprox(expected)} ${bet.side} on runner ${bibOf(bet.slot)}.`);
            void refresh();
            onChanged();
          }}
        />
      )}
    </section>
  );
}
