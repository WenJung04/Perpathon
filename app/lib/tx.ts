// Sending transactions from the browser: the wallet signs, we send and wait tolerantly, and every failure
// becomes a short `UserFacingError` the UI can show as is. `sendPriced` is for the instructions that carry a Pyth Pro
// price (trade, liquidate, run_checkpoint): it fetches the price from /api/price right before signing.
//
// Never shows an unknown error's own text: RPC and fetch errors can carry the endpoint URL (which may hold a key).
import { customErrorCode, failedProgram, PERPATHON_IDL, PM_AMM_PROGRAM_ID, STALE_PRICE, type ProUpdate } from "@perpathon/client";
import {
  ComputeBudgetProgram,
  Transaction,
  type Connection,
  type Keypair,
  type PublicKey,
  type TransactionInstruction,
  type VersionedTransaction,
} from "@solana/web3.js";

// ---------------------------------------------------------------------------
// Errors

export type UserFacingCode =
  | "no-wallet"
  | "rejected"
  | "prices-moved"
  | "prices-unavailable"
  | "rate-limited"
  | "timeout"
  | "insufficient-sol"
  | "insufficient-usdc"
  | "program"
  | "not-confirmed"
  | "expired"
  | "unknown";

/** An error whose `message` is fit to show a player as is. `code` is for the UI to branch on. */
export class UserFacingError extends Error {
  readonly code: UserFacingCode;
  /** The transaction's signature, once it was sent (it may have landed even when this is thrown). */
  signature?: string;
  /** A short technical hint for the console (program log tail, URLs removed). Not for users. */
  readonly detail?: string;

  constructor(code: UserFacingCode, message: string, extra: { signature?: string; detail?: string } = {}) {
    super(message);
    this.name = "UserFacingError";
    this.code = code;
    this.signature = extra.signature;
    this.detail = extra.detail;
  }
}

/** The program's own error messages by code (6000 and up), from the committed IDL. */
const PROGRAM_ERRORS = new Map<number, string>(PERPATHON_IDL.errors.map((e): [number, string] => [e.code, e.msg]));

/**
 * pm-AMM's own errors (its codes also start at 6000, so they must not be read through the table above: its 6007 is
 * "Slippage tolerance exceeded", Perpathon's is "Checkpoint is not due yet"). Copy for the ones a bettor can meet.
 */
const PM_AMM_ERRORS = new Map<number, string>([
  [6000, "This market has already been settled"],
  [6001, "This market is not settled yet"],
  [6002, "Betting on this market has closed"],
  [6003, "This market has not closed yet, try again in a moment"],
  [6004, "This market does not have enough liquidity for that bet"],
  [6005, "That bet is too small, try a larger amount"],
  [6006, "You do not hold enough of those tokens"],
  [6007, "The price moved before your bet went through, try again"],
  [6013, "That amount is not valid for this market"],
  [6015, "This market cannot take a bet that big right now, try a smaller one"],
]);

const COPY = {
  noWallet: "Connect a wallet first",
  cannotSign: "This wallet cannot sign transactions",
  rejected: "You cancelled the request in your wallet",
  pricesMoved: "Prices moved, try again",
  pricesUnavailable: "Prices are unavailable, try again",
  rateLimited: "Too many price requests, wait a moment and try again",
  priceTimeout: "Prices took too long to arrive, try again",
  noSol: "You need a little devnet SOL for fees. Get some at faucet.solana.com",
  noUsdc: "Not enough test USDC for that",
  notConfirmed: "The transaction was sent but we could not confirm it. Check the explorer before trying again",
  expired: "The transaction did not go through in time, try again",
  unknown: "Something went wrong, try again",
} as const;

/** The text an error carries, for matching: its message, name and program log (a `SendTransactionError` keeps it in `logs`). */
function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  const e = error as { name?: unknown; message?: unknown; logs?: unknown; transactionLogs?: unknown } | null;
  const logs = [e?.logs, e?.transactionLogs].find(Array.isArray) as unknown[] | undefined;
  return [e?.name, e?.message, ...(logs ?? [])].filter((part) => typeof part === "string").join("\n");
}

/** `text` for the console: URLs (they can hold a key) removed, the end kept, short. */
function safeDetail(text: string): string {
  const clean = text.replace(/https?:\/\/\S+/gi, "[url]");
  return clean.length > 400 ? `...${clean.slice(-400)}` : clean;
}

/** Turns anything thrown while sending a transaction into a `UserFacingError`. An unrecognised error also logs its technical detail to the console. */
export function toUserFacing(error: unknown): UserFacingError {
  const result = classify(error);
  if (result.code === "unknown" && typeof console !== "undefined") {
    console.error("[perpathon] unrecognised error:", result.detail ?? safeDetail(errorText(error)));
  }
  return result;
}

function classify(error: unknown): UserFacingError {
  if (error instanceof UserFacingError) return error;
  const text = errorText(error);
  const detail = safeDetail(text);
  const e = error as { name?: string; code?: unknown } | null;

  if (e?.name === "WalletSignTransactionError" || e?.code === 4001 || /user rejected|rejected the request|request (was )?(rejected|declined|denied)|user denied|user cancel/i.test(text)) {
    return new UserFacingError("rejected", COPY.rejected, { detail });
  }
  // The program that failed decides which table the code belongs to (inner failures are logged first).
  const failed = failedProgram(text);
  if (failed?.program === PM_AMM_PROGRAM_ID.toBase58()) {
    return new UserFacingError("program", PM_AMM_ERRORS.get(failed.code) ?? COPY.unknown, { detail });
  }
  if (STALE_PRICE.test(text)) return new UserFacingError("prices-moved", COPY.pricesMoved, { detail });
  if (/insufficient lamports|insufficient funds for (fee|rent)|InsufficientFundsFor(Fee|Rent)|no record of a prior credit/i.test(text)) {
    return new UserFacingError("insufficient-sol", COPY.noSol, { detail });
  }
  if (/Error: insufficient funds|custom program error: 0x1\b/i.test(text)) {
    return new UserFacingError("insufficient-usdc", COPY.noUsdc, { detail });
  }
  const code = customErrorCode(text);
  const message = code === null ? undefined : PROGRAM_ERRORS.get(code);
  if (message) return new UserFacingError("program", message, { detail });
  if (/blockhash not found|block height exceeded|has expired/i.test(text)) {
    return new UserFacingError("expired", COPY.expired, { detail });
  }
  if (/not confirmed in|unknown if it succeeded/i.test(text)) {
    return new UserFacingError("not-confirmed", COPY.notConfirmed, { detail });
  }
  return new UserFacingError("unknown", COPY.unknown, { detail });
}

// ---------------------------------------------------------------------------
// The price

/** The program's price windows, in microseconds (constants.rs): a trade price may be 10 s old, a liquidation or checkpoint price 5 s. */
export const TRADE_MAX_AGE_US = 10_000_000;
export const CRANK_MAX_AGE_US = 5_000_000;
/** A price may be at most this far ahead of the chain's clock (constants.rs `FUTURE_SKEW_US`). */
export const FUTURE_SKEW_US = 5_000_000;

/** How long to wait for /api/price. The route's own upstream retries can hold it for 30 s or more when Pyth hangs. */
export const PRICE_FETCH_TIMEOUT_MS = 8_000;

export type PriceFetchOptions = {
  /** Only accept a price stamped at or after this (microseconds). A checkpoint passes the stage deadline. */
  notBeforeUs?: bigint | number | string;
  timeoutMs?: number;
  /** For tests. */
  fetch?: typeof fetch;
};

function isProUpdate(body: unknown): body is ProUpdate {
  const u = body as Partial<ProUpdate> | null;
  return (
    typeof u === "object" &&
    u !== null &&
    typeof u.messageHex === "string" &&
    typeof u.timestampUs === "string" &&
    ["SOL", "BTC", "ETH"].every((m) => typeof u.prices?.[m as "SOL"] === "number" && typeof u.feeds?.[m as "SOL"]?.price === "string")
  );
}

/** A signed Pyth Pro update from /api/price. Gives up after `PRICE_FETCH_TIMEOUT_MS` and aborts the request. */
export async function fetchPriceUpdate(options: PriceFetchOptions = {}): Promise<ProUpdate> {
  const { notBeforeUs, timeoutMs = PRICE_FETCH_TIMEOUT_MS } = options;
  const url = notBeforeUs === undefined ? "/api/price" : `/api/price?notBeforeUs=${String(notBeforeUs)}`;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const init = { signal: controller.signal, cache: "no-store" } as const;
    const response = options.fetch ? await options.fetch(url, init) : await fetch(url, init);
    if (response.status === 429) throw new UserFacingError("rate-limited", COPY.rateLimited);
    if (!response.ok) throw new UserFacingError("prices-unavailable", COPY.pricesUnavailable);
    const body: unknown = await response.json();
    if (!isProUpdate(body)) throw new UserFacingError("prices-unavailable", COPY.pricesUnavailable);
    return body;
  } catch (error) {
    if (error instanceof UserFacingError) throw error;
    throw timedOut
      ? new UserFacingError("timeout", COPY.priceTimeout)
      : new UserFacingError("prices-unavailable", COPY.pricesUnavailable);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Sending

/** What `useWallet()` and `useAnchorWallet()` both provide. */
export type PricedWallet = {
  publicKey: PublicKey | null | undefined;
  signTransaction?: (<T extends Transaction | VersionedTransaction>(transaction: T) => Promise<T>) | undefined;
};

export type TxConnection = Pick<Connection, "getLatestBlockhash" | "sendRawTransaction" | "getSignatureStatuses" | "getBlockHeight">;

export type TxStatus = "pricing" | "signing" | "sending" | "confirming";

export type SendTxOptions = {
  wallet: PricedWallet;
  connection: TxConnection;
  /** Instructions that go first, e.g. `computeLimitIx(...)`. */
  before?: TransactionInstruction[];
  /** Signers besides the wallet (they sign after it, as wallets may change the transaction). */
  extraSigners?: Keypair[];
  /** Progress, for a button label. */
  onStatus?: (status: TxStatus) => void;
  /** Pause between status reads while confirming. Default 1000. */
  pollMs?: number;
};

/** Failed status reads in a row that confirming puts up with. */
export const CONFIRM_MAX_READ_FAILURES = 5;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Waits for `signature` to reach `confirmed` by asking for its status (no websocket). The transaction is already out, so a
 * failed read is not a failed send: it is tried again, up to `CONFIRM_MAX_READ_FAILURES` in a row, until the blockhash expires.
 */
async function confirm(connection: TxConnection, signature: string, lastValidBlockHeight: number, pollMs: number): Promise<void> {
  let failures = 0;
  for (;;) {
    try {
      const status = (await connection.getSignatureStatuses([signature])).value[0];
      if (status?.err) {
        // A definite answer: it landed and failed. The error's text names the program error.
        throw Object.assign(new Error(`transaction failed: ${JSON.stringify(status.err)}`), { definite: true });
      }
      if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return;
      if (!status && (await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) {
        throw new UserFacingError("expired", COPY.expired, { signature });
      }
      failures = 0;
    } catch (error) {
      if (error instanceof UserFacingError || (error as { definite?: boolean }).definite) throw error;
      if (++failures >= CONFIRM_MAX_READ_FAILURES) {
        throw new UserFacingError("not-confirmed", COPY.notConfirmed, { signature });
      }
    }
    await sleep(pollMs);
  }
}

/**
 * Signs `instructions` with the wallet, sends them (the node simulates first) and waits until they are confirmed.
 * Throws a `UserFacingError` for every failure, with the `signature` once there is one.
 */
export async function sendTx(instructions: TransactionInstruction[], options: SendTxOptions): Promise<{ signature: string }> {
  const { wallet, connection, onStatus, pollMs = 1_000 } = options;
  const payer = wallet.publicKey;
  if (!payer) throw new UserFacingError("no-wallet", COPY.noWallet);
  if (!wallet.signTransaction) throw new UserFacingError("no-wallet", COPY.cannotSign);

  let signature: string | undefined;
  try {
    const latest = await connection.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: payer, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight });
    tx.add(...(options.before ?? []), ...instructions);
    onStatus?.("signing");
    const signed = await wallet.signTransaction(tx);
    const others = (options.extraSigners ?? []).filter((s) => !s.publicKey.equals(payer));
    if (others.length > 0) signed.partialSign(...others);
    onStatus?.("sending");
    signature = await connection.sendRawTransaction(signed.serialize(), { preflightCommitment: "confirmed" });
    onStatus?.("confirming");
    await confirm(connection, signature, latest.lastValidBlockHeight, pollMs);
    return { signature };
  } catch (error) {
    const failure = toUserFacing(error);
    if (signature && !failure.signature) failure.signature = signature;
    throw failure;
  }
}

export type SendPricedOptions = SendTxOptions & {
  /** Only a price stamped at or after this, in microseconds (run_checkpoint: the stage deadline). */
  notBeforeUs?: bigint | number | string;
  /** How many more times to price and sign again after a stale-price rejection (error 6000). Default 1. */
  retries?: number;
  /** The chain's clock (`useChainClock()`); used to judge the price's age. Without it only `notBeforeUs` is checked. */
  clock?: { nowMs(): number };
  /** The age the program accepts for this instruction: `TRADE_MAX_AGE_US` (default) or `CRANK_MAX_AGE_US`. */
  maxAgeUs?: number;
  /** For tests. */
  fetch?: typeof fetch;
  /** Pause before pricing again after a price that is already stale. Default 500 (the route caches for 400 ms). */
  refetchPauseMs?: number;
  /** Called before each retry after a stale-price rejection, with the retry number from 1. */
  onRetry?: (attempt: number) => void;
};

/**
 * A priced transaction carries a compute-budget pair of its own. A wallet (Phantom) puts compute-budget instructions of its
 * own in front of a transaction that has none, which moves the program instruction two places and breaks the ed25519 check
 * (its offsets name the program instruction's index). With ours in front the wallet leaves the transaction alone, and the
 * builders are told how many instructions precede their pair (`build`'s second argument).
 */
// A function, not a constant: building the instructions at import time breaks under jsdom (a Uint8Array from another realm).
const pricedBefore = (): TransactionInstruction[] => [
  ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
];

/** Extra price fetches allowed, per attempt, for a price already stale on arrival, before the chain is left to decide. */
const MAX_STALE_REFETCHES = 2;

/** A price older than the window on the chain's clock (the program floors it to whole seconds), or from before `notBeforeUs`. */
function staleOnArrival(update: ProUpdate, options: SendPricedOptions): boolean {
  const stamp = BigInt(update.timestampUs);
  if (options.notBeforeUs !== undefined && stamp < BigInt(options.notBeforeUs)) return true;
  if (!options.clock) return false;
  const chainNowUs = BigInt(Math.floor(options.clock.nowMs() / 1000)) * 1_000_000n;
  return chainNowUs - stamp > BigInt(options.maxAgeUs ?? TRADE_MAX_AGE_US);
}

/**
 * Prices, builds, signs, sends and confirms a transaction that carries a Pyth Pro price.
 *
 * - The price is fetched right before building and never reused: `build(update)` returns the instructions (use
 *   `tradeIxs`, `liquidateIxs` or `runCheckpointIxs` from `@perpathon/client`; if anything goes before their pair, pass
 *   `precedingIxs` to them and `before` here).
 * - A price already too old on the chain's clock (or from before `notBeforeUs`) is fetched again, at most twice, without
 *   using a retry; after that the chain decides, so a wrong clock cannot block sending.
 * - A stale-price rejection (6000: the price aged during the wallet prompt, or the league saw a newer one) fetches a fresh
 *   price and asks the wallet to sign again, up to `retries` times, then throws "Prices moved, try again".
 * - Nothing else is retried: a rejection in the wallet, no SOL or mUSDC, or any other program error ends it.
 *
 * Returns the signature and the update that went through.
 */
export async function sendPriced(
  build: (update: ProUpdate, precedingIxs: number) => TransactionInstruction[] | Promise<TransactionInstruction[]>,
  options: SendPricedOptions,
): Promise<{ signature: string; update: ProUpdate }> {
  const retries = options.retries ?? 1;
  const before = options.before ?? pricedBefore();
  const fetchOptions = { notBeforeUs: options.notBeforeUs, fetch: options.fetch };
  for (let attempt = 0; ; attempt++) {
    options.onStatus?.("pricing");
    let update = await fetchPriceUpdate(fetchOptions);
    for (let extra = 0; extra < MAX_STALE_REFETCHES && staleOnArrival(update, options); extra++) {
      await sleep(options.refetchPauseMs ?? 500);
      update = await fetchPriceUpdate(fetchOptions);
    }
    try {
      const { signature } = await sendTx(await build(update, before.length), { ...options, before });
      return { signature, update };
    } catch (error) {
      const failure = toUserFacing(error);
      if (failure.code !== "prices-moved" || attempt >= retries) throw failure;
      options.onRetry?.(attempt + 1);
    }
  }
}
