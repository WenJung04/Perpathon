"use client";

import { MARKETS, marksE6, tradeIxs, type LeagueView, type Market, type SlotView } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import type { PublicKey } from "@solana/web3.js";
import { useId, useMemo, useState } from "react";
import type { ChainClock } from "@/lib/hooks/useChainClock";
import { checkpointNumber, formatChips, formatPrice } from "@/lib/league";
import { ACTIVE_STAGE_NOTIONAL_E6, type Marks } from "@/lib/race";
import { chipsToSize, parseChips, previewTrade } from "@/lib/ticket";
import { sendPriced, toUserFacing } from "@/lib/tx";
import { BUSY_LABEL, type Busy } from "./busy";

const ACTIVE_CHIPS = Number(ACTIVE_STAGE_NOTIONAL_E6 / 1_000_000n);
const dash = "–";

function Card({ children, headingId }: { children: React.ReactNode; headingId: string }) {
  return (
    <section aria-labelledby={headingId} className="area-primary rounded-2xl border-[3px] border-ink bg-panel p-5">
      <h2 id={headingId} className="m-0 mb-3.5 font-display text-[30px] font-bold">
        Trade
      </h2>
      {children}
    </section>
  );
}

/**
 * The trade ticket: market, long or short, an amount in chips (at least 100), and a preview of leverage, liquidation
 * price and fee before sending. It sends `tradeIxs` through `sendPriced` on the default 10 s price window, sizing the
 * trade at the price that actually goes into the transaction. `slot` is the connected wallet's own slot.
 */
export function TradeTicket({
  address,
  league,
  slot,
  marks,
  prices,
  clock,
  onTraded,
}: {
  address: PublicKey;
  league: LeagueView;
  slot: SlotView | null;
  marks: Marks | null;
  prices: Record<Market, number> | null;
  clock: ChainClock;
  /** Called after a trade landed, so the page reads the race again. */
  onTraded: () => void;
}) {
  const headingId = useId();
  const amountId = useId();
  const hintId = useId();
  const errorId = useId();
  const wallet = useWallet();
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();
  const [market, setMarket] = useState<Market>("SOL");
  const [side, setSide] = useState<"long" | "short">("long");
  const [raw, setRaw] = useState("");
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  const parsed = useMemo(() => parseChips(raw), [raw]);
  const preview = useMemo(
    () => (parsed.ok && marks && slot ? previewTrade({ slot, league, marks, market, side, chips: parsed.chips }) : null),
    [parsed, marks, slot, league, market, side],
  );

  if (!wallet.publicKey) {
    return (
      <Card headingId={headingId}>
        <button type="button" className="inline-flex min-h-12 w-full items-center justify-center rounded-[10px] bg-ink px-4 py-3.5 font-bold text-white hover:bg-[#1a2750]" onClick={() => setVisible(true)}>
          Connect a wallet to trade
        </button>
      </Card>
    );
  }
  if (!slot) {
    return (
      <Card headingId={headingId}>
        <p className="m-0 text-body">You are watching this race. Only runners can trade.</p>
      </Card>
    );
  }
  if (slot.status !== "ALIVE") {
    return (
      <Card headingId={headingId}>
        <p className="m-0 text-body">You are out of this race. Watch it to the end.</p>
      </Card>
    );
  }

  const player = wallet.publicKey;
  const message = parsed.ok ? null : parsed.message;
  const blocked = busy !== null || !parsed.ok || !marks || !preview || preview.error !== null;
  const amountText = parsed.ok ? formatChips(parsed.chips) : "";
  const buttonLabel = busy
    ? BUSY_LABEL[busy]
    : !parsed.ok
      ? raw.trim() === "" ? "Enter an amount" : "Enter a valid amount"
      : !marks ? "Waiting for prices" : `Open ${side}, ${amountText} chips`;

  const submit = async () => {
    if (blocked || !parsed.ok) return;
    const chips = parsed.chips;
    setBusy("preparing");
    setError(null);
    setConfirmed(false);
    try {
      await sendPriced(
        (update, precedingIxs) => {
          // Sized at the price that goes into the transaction, so the notional is what was asked for (and at least 100 chips).
          const size = chipsToSize(chips, marksE6(update)[market]);
          return tradeIxs(update, { player, league: address, market, sizeDelta: side === "long" ? size : -size, precedingIxs });
        },
        { wallet, connection, clock, onStatus: setBusy },
      );
      setRaw("");
      setConfirmed(true);
      onTraded();
    } catch (e) {
      setError(toUserFacing(e).message);
    } finally {
      setBusy(null);
    }
  };

  const needed = Math.max(0, Math.ceil(ACTIVE_CHIPS - Number(slot.stageNotional) / 1e6));
  let hint: string | null = null;
  if (preview && !preview.error && !preview.activeNow) {
    hint = preview.activeAfter
      ? `This trade takes your stage volume to ${formatChips(ACTIVE_CHIPS)}, so you count as active at checkpoint ${checkpointNumber(league)}.`
      : `After this trade you still need ${formatChips(Math.ceil(ACTIVE_CHIPS - preview.stageAfter))} more chips of trading this stage to count as active.`;
  } else if (!preview && needed > 0) {
    hint = `Trade ${formatChips(needed)} more chips this stage to count as active. Idle runners are cut first.`;
  }

  const toggle = (on: boolean, tone: string) =>
    `min-h-11 rounded-lg px-1 py-2 font-bold ${on ? tone : "border-[1.5px] border-[#D5DBEA] bg-panel text-ink"}`;
  const price = (m: Market) => (prices ? formatPrice(prices[m]) : null);

  return (
    <Card headingId={headingId}>
      <div role="group" aria-label="Market" className="mb-3 grid grid-cols-3 gap-1.5">
        {MARKETS.map((m) => (
          <button
            key={m}
            type="button"
            aria-pressed={market === m}
            aria-label={price(m) ? `${m} ${price(m)}` : m}
            className={`${toggle(market === m, "border-2 border-course bg-[#EEF2FF] text-ink")} leading-tight`}
            onClick={() => setMarket(m)}
          >
            {m}
            <br />
            <span className="num text-[13px] font-medium">{price(m) ?? dash}</span>
          </button>
        ))}
      </div>
      <div role="group" aria-label="Direction" className="mb-3.5 grid grid-cols-2 gap-1.5">
        <button type="button" aria-pressed={side === "long"} className={toggle(side === "long", "border-0 bg-long text-white")} onClick={() => setSide("long")}>
          Long
        </button>
        <button
          type="button"
          aria-pressed={side === "short"}
          className={side === "short" ? toggle(true, "border-0 bg-short text-white") : "min-h-11 rounded-lg border-[1.5px] border-[#D5DBEA] bg-panel px-1 py-2 font-bold text-short"}
          onClick={() => setSide("short")}
        >
          Short
        </button>
      </div>
      <label htmlFor={amountId} className="mb-1.5 block text-[13px] font-semibold">
        Amount in chips
      </label>
      <input
        id={amountId}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder="At least 100"
        value={raw}
        aria-invalid={message !== null}
        aria-describedby={message ? errorId : hintId}
        className="num box-border w-full rounded-lg border-[1.5px] border-rule bg-panel px-3 py-[11px] text-lg font-semibold text-ink"
        onChange={(e) => {
          setRaw(e.target.value);
          setConfirmed(false);
        }}
      />
      {message ? (
        <p id={errorId} className="mb-0 mt-1.5 text-[13px] font-semibold text-short">
          {message}
        </p>
      ) : (
        <p id={hintId} className="mb-0 mt-1.5 text-[13px] text-muted">
          Chips of notional. Leverage is up to {league.maxLeverage}x.
        </p>
      )}
      {preview?.error && <p className="mb-0 mt-1.5 text-[13px] font-semibold text-short">{preview.error}</p>}
      <div role="group" aria-label="Trade preview">
        <dl className="num my-3.5 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5 text-sm">
          <dt className="text-muted">Leverage after trade</dt>
          <dd className="m-0 text-right font-semibold">{preview && Number.isFinite(preview.leverage) ? `${preview.leverage.toFixed(1)}x` : dash}</dd>
          <dt className="text-muted">Liquidation price</dt>
          <dd className="m-0 text-right font-semibold">{preview ? (preview.liquidationPrice === null ? "None" : formatPrice(preview.liquidationPrice)) : dash}</dd>
          <dt className="text-muted">Fee</dt>
          <dd className="m-0 text-right font-semibold">{preview ? `${formatChips(preview.fee, 2)} chips` : dash}</dd>
        </dl>
      </div>
      <button
        type="button"
        disabled={blocked}
        aria-busy={busy !== null}
        className={`inline-flex min-h-12 w-full items-center justify-center rounded-[10px] px-4 py-3.5 text-base font-bold text-white disabled:opacity-60 ${
          side === "long" ? "bg-course hover:bg-[#1a43d9]" : "bg-short hover:bg-[#a31f15]"
        }`}
        onClick={submit}
      >
        {buttonLabel}
      </button>
      {hint && <p className="mb-0 mt-2.5 rounded-lg bg-[#FFF4CC] px-2.5 py-2 text-[13px] text-[#7A4B00]">{hint}</p>}
      {error && (
        <p role="alert" className="mb-0 mt-3 font-semibold text-short">
          {error}
        </p>
      )}
      {confirmed && (
        <p role="status" className="mb-0 mt-3 font-semibold text-long">
          Trade confirmed
        </p>
      )}
    </Card>
  );
}
