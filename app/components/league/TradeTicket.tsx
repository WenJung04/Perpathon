"use client";

import { MARKETS, marksE6, tradeIxs, type LeagueView, type Market, type SlotView } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import type { PublicKey } from "@solana/web3.js";
import { useId, useMemo, useState } from "react";
import type { ChainClock } from "@/lib/hooks/useChainClock";
import { checkpointNumber, formatChips, formatPrice } from "@/lib/league";
import { ACTIVE_STAGE_NOTIONAL_E6, type Marks } from "@/lib/race";
import { chipFigures, chipsToSize, MIN_TRADE_CHIPS, parseChips, previewTrade } from "@/lib/ticket";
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

/** The leverage the slider starts on: enough to count as active with a fifth of the stack, far from the limit. */
const DEFAULT_LEVERAGE = 5;

/**
 * The trade ticket: market, long or short, the margin to put in (chips) and a leverage slider, and a preview of the
 * position, leverage, liquidation price and fee before sending. The position is margin x leverage chips of notional (at
 * least 100). The chips in use are the runner's notional over the leverage setting, as on a cross-margin exchange: the
 * program itself only knows equity and notional. It sends `tradeIxs` through `sendPriced` on the default 10 s price window,
 * sizing the trade at the price that actually goes into the transaction. `slot` is the connected wallet's own slot.
 */
export function TradeTicket({
  address,
  league,
  slot,
  marks,
  prices,
  clock,
  onTraded,
  initialLeverage,
  market: chosenMarket,
  onMarketChange,
}: {
  address: PublicKey;
  league: LeagueView;
  slot: SlotView | null;
  marks: Marks | null;
  prices: Record<Market, number> | null;
  clock: ChainClock;
  /** Called after a trade landed, so the page reads the race again. */
  onTraded: () => void;
  /** Where the leverage slider starts (default 5x, at most the league's limit). */
  initialLeverage?: number;
  /** The market, when the page chooses it (the chart shares it); without this the ticket keeps its own choice. */
  market?: Market;
  onMarketChange?: (market: Market) => void;
}) {
  const headingId = useId();
  const levId = useId();
  const amountId = useId();
  const hintId = useId();
  const errorId = useId();
  const wallet = useWallet();
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();
  const [ownMarket, setOwnMarket] = useState<Market>("SOL");
  const market = chosenMarket ?? ownMarket;
  const setMarket = onMarketChange ?? setOwnMarket;
  const [side, setSide] = useState<"long" | "short">("long");
  const [raw, setRaw] = useState("");
  const [leverage, setLeverage] = useState(() => Math.max(1, Math.min(initialLeverage ?? DEFAULT_LEVERAGE, league.maxLeverage)));
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  // The amount typed is the margin; the position is that many chips times the leverage.
  const parsed = useMemo(() => parseChips(raw, { min: 1 }), [raw]);
  const positionChips = parsed.ok ? parsed.chips * leverage : 0;
  const belowMinimum = parsed.ok && positionChips < MIN_TRADE_CHIPS;
  const preview = useMemo(
    () => (parsed.ok && !belowMinimum && marks && slot ? previewTrade({ slot, league, marks, market, side, chips: positionChips }) : null),
    [parsed, belowMinimum, positionChips, marks, slot, league, market, side],
  );
  const figures = useMemo(() => (marks && slot ? chipFigures(slot, marks, leverage) : null), [marks, slot, leverage]);
  // The leverage setting is a promise to the runner: the margin of the positions they hold, and of this one, fits in their chips.
  const notEnoughFree =
    preview !== null && preview.error === null && preview.notionalAfter > preview.notionalNow && preview.notionalAfter / leverage > preview.equityAfter;
  const tradeError = preview?.error ?? (notEnoughFree ? "Not enough free chips for that margin. Raise the leverage or use less" : null);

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
  const message = parsed.ok ? (belowMinimum ? `The minimum trade is ${MIN_TRADE_CHIPS} chips` : null) : parsed.message;
  const blocked = busy !== null || !parsed.ok || belowMinimum || !marks || !preview || tradeError !== null;
  const amountText = formatChips(positionChips);
  const buttonLabel = busy
    ? BUSY_LABEL[busy]
    : !parsed.ok || belowMinimum
      ? raw.trim() === "" ? "Enter an amount" : "Enter a valid amount"
      : !marks ? "Waiting for prices" : `Open ${side}, ${amountText} chips`;

  const submit = async () => {
    if (blocked || !parsed.ok) return;
    const chips = positionChips;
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
      <dl className="num mb-3.5 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 rounded-lg bg-ground px-3 py-2.5 text-sm" aria-label="Your chips">
        <dt className="text-muted">Your chips</dt>
        <dd className="m-0 text-right font-semibold">{figures ? formatChips(figures.equity) : dash}</dd>
        <dt className="text-muted">In positions (at {leverage}x)</dt>
        <dd className="m-0 text-right font-semibold">{figures ? formatChips(figures.inUse) : dash}</dd>
        <dt className="text-muted">Free to trade</dt>
        <dd className="m-0 text-right font-semibold">{figures ? formatChips(figures.free) : dash}</dd>
      </dl>
      <div className="mb-3.5">
        <div className="mb-1 flex items-baseline justify-between">
          <label htmlFor={levId} className="text-[13px] font-semibold">
            Leverage
          </label>
          <span aria-hidden="true" className="num text-lg font-bold">
            {leverage}x
          </span>
        </div>
        <input
          id={levId}
          type="range"
          min={1}
          max={league.maxLeverage}
          step={1}
          value={leverage}
          aria-valuetext={`${leverage}x`}
          className="block w-full accent-course"
          onChange={(e) => {
            setLeverage(Number(e.target.value));
            setConfirmed(false);
          }}
        />
        <div aria-hidden="true" className="num mt-0.5 flex justify-between text-xs text-muted">
          <span>1x</span>
          <span>{Math.round(league.maxLeverage / 2)}x</span>
          <span>{league.maxLeverage}x</span>
        </div>
      </div>
      <label htmlFor={amountId} className="mb-1.5 block text-[13px] font-semibold">
        Margin in chips
      </label>
      <input
        id={amountId}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder="Chips to put in"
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
          Chips you put in. The position is margin x leverage.
        </p>
      )}
      {figures && figures.free > 0 && (
        <div role="group" aria-label="Margin shortcuts" className="mt-2 grid grid-cols-3 gap-1.5">
          {[
            ["25%", 0.25],
            ["50%", 0.5],
            ["Max", 1],
          ].map(([label, share]) => (
            <button
              key={label as string}
              type="button"
              className="min-h-9 rounded-lg border-[1.5px] border-[#D5DBEA] bg-panel px-1 text-[13px] font-bold text-ink hover:bg-ground"
              onClick={() => {
                setRaw(String(Math.max(1, Math.floor(figures.free * (share as number)))));
                setConfirmed(false);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {tradeError && <p className="mb-0 mt-1.5 text-[13px] font-semibold text-short">{tradeError}</p>}
      <div role="group" aria-label="Trade preview">
        <dl className="num my-3.5 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5 text-sm">
          <dt className="text-muted">Position size</dt>
          <dd className="m-0 text-right font-semibold">{parsed.ok && !belowMinimum ? `${formatChips(positionChips)} chips` : dash}</dd>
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
