"use client";

import { PM_AMM_CU_LIMIT, computeLimitIx, formatUsdc, marketAuthorityPda, swapIxs } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { PublicKey } from "@solana/web3.js";
import { useId, useMemo, useState } from "react";
import { Modal } from "@/components/Modal";
import { GET_STARTED_HREF } from "@/components/SiteHeader";
import type { Funds } from "@/lib/hooks/useFunds";
import { centsLabel, formatApprox, minOutputOf, parseMusdc, poolPhase, quoteBuy, SLIPPAGE_BPS, SWAP_FEE_BPS, type Pool, type Winner } from "@/lib/markets";
import { sendTx, toUserFacing } from "@/lib/tx";
import { BUSY_LABEL, type Busy } from "./busy";

/**
 * "Buy yes" / "Buy no" on one runner's market: an amount in test USDC, what it buys (the client's estimate of the program's
 * swap) and the least the swap may give before it is refused. It sends the pm-AMM swap (`swapIxs`: the four idempotent
 * account creations, then the swap) with a compute-unit limit first, signed by the wallet; no price update is involved.
 */
export function BetDialog({
  league,
  pool,
  side,
  runner,
  bib,
  nowSecs,
  funds,
  onClose,
  onBought,
}: {
  /** The league account (its market-authority PDA receives half of pm-AMM's fee). */
  league: PublicKey;
  pool: Pool;
  side: Winner;
  /** `4fTq…9aLc` or `You`: who the question is about. */
  runner: string;
  bib: string;
  nowSecs: number;
  funds: Funds;
  onClose: () => void;
  /** Called once the swap landed, with the tokens it was expected to buy. */
  onBought: (expected: bigint) => void;
}) {
  const wallet = useWallet();
  const { connection } = useConnection();
  const ids = { amount: useId(), error: useId(), hint: useId() };
  const [raw, setRaw] = useState("");
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);

  const yes = side === "YES";
  const word = yes ? "yes" : "no";
  const parsed = parseMusdc(raw);
  const amount = parsed.ok ? parsed.units : null;
  const quote = useMemo(() => (amount === null ? null : quoteBuy(pool, side, amount, nowSecs)), [pool, side, amount, nowSecs]);
  const tooPoor = amount !== null && funds.usdc !== null && amount > funds.usdc;

  let message: string | null = parsed.ok ? null : parsed.message;
  if (amount !== null && tooPoor) message = `That is more than the ${formatUsdc(funds.usdc!)} test USDC you have.`;
  else if (amount !== null && !quote) {
    message = poolPhase(pool, nowSecs) === "open" ? "That is more than this market can take right now, try less" : "Betting on this market has closed";
  }

  const ready = quote !== null && !tooPoor && busy === null;

  const submit = async () => {
    const trader = wallet.publicKey;
    if (!trader || !quote || amount === null) return;
    setBusy("preparing");
    setError(null);
    try {
      const ixs = swapIxs({
        trader,
        marketId: pool.marketId,
        marketAuthority: marketAuthorityPda(league),
        direction: yes ? "usdcToYes" : "usdcToNo",
        amountIn: amount,
        minOutput: minOutputOf(quote.output),
      });
      await sendTx(ixs, { wallet, connection, before: [computeLimitIx(PM_AMM_CU_LIMIT)], onStatus: setBusy });
      void funds.refresh();
      onBought(quote.output);
    } catch (e) {
      setError(toUserFacing(e).message);
    } finally {
      setBusy(null);
    }
  };

  const sideTone = yes ? "text-course" : "text-ink";

  return (
    <Modal title={`Buy ${word} on ${bib}`} onClose={onClose} dismissible={busy === null}>
      <p className="mb-4 mt-0 text-body">
        Will <strong className="text-ink">{runner}</strong> survive to the finish? Each {yes ? "YES" : "NO"} token pays 1 test USDC if{" "}
        {yes ? "they do" : "they do not"}, and nothing if {yes ? "they do not" : "they do"}.
      </p>
      <label htmlFor={ids.amount} className="mb-1.5 block text-[13px] font-semibold">
        Amount in test USDC
      </label>
      <input
        id={ids.amount}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        placeholder="For example 5"
        value={raw}
        aria-invalid={message !== null}
        aria-describedby={message ? ids.error : ids.hint}
        className="num box-border w-full rounded-lg border border-rule bg-panel px-3 py-[11px] text-lg font-semibold text-ink"
        onChange={(e) => setRaw(e.target.value)}
      />
      {message ? (
        <p id={ids.error} className="mb-0 mt-1.5 text-[13px] font-semibold text-short">
          {message}
          {tooPoor && (
            <>
              {" "}
              <a href={GET_STARTED_HREF}>Get test USDC</a>
            </>
          )}
        </p>
      ) : (
        <p id={ids.hint} className="mb-0 mt-1.5 text-[13px] text-muted">
          {funds.usdc !== null ? `You have ${formatUsdc(funds.usdc)} test USDC. ` : ""}pm-AMM takes a {Number(SWAP_FEE_BPS) / 100}% fee.
        </p>
      )}
      <div role="group" aria-label="Bet preview">
        <dl className="num my-3.5 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5 text-sm">
          <dt className="text-muted">Fee ({Number(SWAP_FEE_BPS) / 100}%)</dt>
          <dd className="m-0 text-right font-semibold">{quote ? `${formatApprox(quote.fee)} test USDC` : "–"}</dd>
          <dt className="text-muted">You get about</dt>
          <dd className={`m-0 text-right font-semibold ${sideTone}`}>{quote ? `${formatApprox(quote.output)} ${yes ? "YES" : "NO"}` : "–"}</dd>
          <dt className="text-muted">Pays out if you are right</dt>
          <dd className="m-0 text-right font-semibold">{quote ? `${formatApprox(quote.output)} test USDC` : "–"}</dd>
          <dt className="text-muted">Yes price after</dt>
          <dd className="m-0 text-right font-semibold">{quote ? centsLabel(quote.priceAfter) : "–"}</dd>
          <dt className="text-muted">Least you accept</dt>
          <dd className="m-0 text-right font-semibold">{quote ? `${formatApprox(minOutputOf(quote.output))} ${yes ? "YES" : "NO"}` : "–"}</dd>
        </dl>
      </div>
      <p className="mb-3.5 mt-0 text-[13px] text-muted">
        If the price moves more than {Number(SLIPPAGE_BPS) / 100}% against you before the bet lands, it is refused and nothing is spent.
      </p>
      <div className="flex flex-col gap-2.5 sm:flex-row-reverse">
        <button
          type="button"
          disabled={!ready}
          aria-busy={busy !== null}
          className={`inline-flex min-h-12 w-full items-center justify-center rounded-full px-4 py-3.5 text-base font-bold disabled:opacity-60 ${
            yes ? "bg-course text-onaccent hover:bg-finish" : "border border-rule bg-raised text-ink hover:bg-raised-hover"
          }`}
          onClick={submit}
        >
          {busy ? BUSY_LABEL[busy] : `Buy ${word}`}
        </button>
        <button
          type="button"
          disabled={busy !== null}
          className="inline-flex min-h-12 w-full items-center justify-center rounded-full border border-rule bg-panel px-4 py-3.5 text-base font-bold text-ink disabled:opacity-60"
          onClick={onClose}
        >
          Cancel
        </button>
      </div>
      {error && (
        <p role="alert" className="mb-0 mt-3 font-semibold text-short">
          {error}
        </p>
      )}
    </Modal>
  );
}
