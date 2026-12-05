// The survival markets' pm-AMM pools: decoding, the YES price, and an estimate of what a bet buys. Pure: no React, no
// network except `readMarkets`, and no `@/` imports, so the keeper scripts can import it by relative path.
//
// pm-AMM (github.com/sparkfun-labs/pm-amm, MIT) keeps a pool as reserves x (YES) and y (NO), stored as I80F48 (48 fraction
// bits), and a liquidity constant l_zero. The effective liquidity is L_eff = l_zero * sqrt(T - t) with T the market's end.
// The YES price is P = Phi((y - x) / L_eff) (program: `pm_math::price_from_reserves`), with Phi built on the Abramowitz and
// Stegun 7.1.26 erf, the same as the program's. Time does not move the price: every swap first "accrues", which keeps the
// price and rescales both reserves by sqrt(T_left_now / T_left_at_last_accrual) (`accrual.rs`). So the price of the stored
// reserves is read with L_eff at `last_accrual_ts`, not at the clock's now.
//
// The quote is the SDK's `estimateSwapOutput` (packages/sdk/src/math.ts) run on the accrued reserves. It is float64, for
// display and for the slippage floor; the program's own fixed-point result may differ by a token or so (tested against a
// result the program gave in LiteSVM: 25,495,321 YES for 10 mUSDC, estimate within 2).
import { BorshAccountsCoder, convertIdlToCamelCase, type BN, type Idl } from "@anchor-lang/core";
import { PM_AMM_IDL, PM_AMM_PROGRAM_ID, ataOf, marketAuthorityPda } from "@perpathon/client";
import { PublicKey, type Connection } from "@solana/web3.js";

/** pm-AMM takes 2% of the USDC leg of every swap (`SWAP_FEE_BPS`), half to its DAO and half to the market creator. */
export const SWAP_FEE_BPS = 200n;
/** How far below the estimate the swap's `min_output` is set: the pool may move, or the float estimate be off by a token. */
export const SLIPPAGE_BPS = 200n;

const BPS = 10_000n;
const Q48 = 2 ** 48;

// ---------------------------------------------------------------------------
// The pool

export type Winner = "YES" | "NO";

/** The fields of a pm-AMM `Market` account that the website reads. Reserves and `lZero` are raw I80F48 bits. */
export type Pool = {
  market: PublicKey;
  marketId: bigint;
  yesMint: PublicKey;
  noMint: PublicKey;
  /** Unix seconds: the market closes (swaps stop) and may be settled from here. */
  endTs: number;
  /** Unix seconds of the last swap or accrual; the stored reserves belong to this moment. */
  lastAccrualTs: number;
  lZero: bigint;
  reserveYes: bigint;
  reserveNo: bigint;
  totalLpShares: bigint;
  resolved: boolean;
  /** `winning_side`: 0 unresolved (null), 1 YES, 2 NO. */
  winner: Winner | null;
  /** The opening price in bps; 0 means 50%. */
  initialPriceBps: number;
};

let marketCoder: BorshAccountsCoder | undefined;
const coder = () => (marketCoder ??= new BorshAccountsCoder(convertIdlToCamelCase(PM_AMM_IDL as unknown as Idl)));

const big = (value: BN | number | bigint): bigint => BigInt(value.toString());

/** The `Market` account at `market`, or `null` when the bytes are not one (wrong discriminator or layout). */
export function decodePool(market: PublicKey, data: Uint8Array): Pool | null {
  try {
    const raw = coder().decode("market", Buffer.from(data.buffer, data.byteOffset, data.byteLength)) as Record<string, unknown>;
    const side = Number(raw.winningSide);
    return {
      market,
      marketId: big(raw.marketId as BN),
      yesMint: raw.yesMint as PublicKey,
      noMint: raw.noMint as PublicKey,
      endTs: Number(big(raw.endTs as BN)),
      lastAccrualTs: Number(big(raw.lastAccrualTs as BN)),
      lZero: big(raw.lZero as BN),
      reserveYes: big(raw.reserveYes as BN),
      reserveNo: big(raw.reserveNo as BN),
      totalLpShares: big(raw.totalLpShares as BN),
      resolved: raw.resolved === true,
      winner: side === 1 ? "YES" : side === 2 ? "NO" : null,
      initialPriceBps: Number(raw.initialPriceBps),
    };
  } catch {
    return null;
  }
}

export type PoolPhase = "unseeded" | "open" | "closed" | "resolved";

/**
 * `resolved`: settled, the winning side pays 1 mUSDC a token. `unseeded`: nobody put liquidity in yet, so a swap would fail.
 * `closed`: the end time passed, swaps are refused, and the market waits for its settlement. `open`: it takes bets.
 */
export function poolPhase(pool: Pool, nowSecs: number): PoolPhase {
  if (pool.resolved) return "resolved";
  if (pool.lZero === 0n || pool.totalLpShares === 0n) return "unseeded";
  if (nowSecs >= pool.endTs) return "closed";
  return "open";
}

// ---------------------------------------------------------------------------
// Normal distribution (the program's, Abramowitz and Stegun 7.1.26)

const phi = (z: number) => Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);

function bigPhi(z: number): number {
  if (z < -8) return 0;
  if (z > 8) return 1;
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + p * x);
  const erf = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1 + (z < 0 ? -1 : 1) * erf);
}

/** The reserve of the other side that goes with a NO reserve `y` (YES x as a function of y): bisection on u. */
function xFromY(y: number, lEff: number): number {
  let lo = -6;
  let hi = 6;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (lEff * (mid * bigPhi(mid) + phi(mid)) < y) lo = mid;
    else hi = mid;
  }
  const u = (lo + hi) / 2;
  return lEff * (u * bigPhi(u) + phi(u) - u);
}

function yFromX(x: number, lEff: number): number {
  let lo = -6;
  let hi = 6;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (lEff * (mid * bigPhi(mid) + phi(mid) - mid) > x) lo = mid;
    else hi = mid;
  }
  const u = (lo + hi) / 2;
  return lEff * (u * bigPhi(u) + phi(u));
}

// ---------------------------------------------------------------------------
// Price and quote

/** The price of YES as a fraction (0..1) from the stored reserves, or `null` when the pool has nothing to price from. */
export function yesPrice(pool: Pool, nowSecs: number): number | null {
  void nowSecs; // accrual keeps the price: it does not depend on the clock
  if (pool.resolved) return pool.winner === "YES" ? 1 : pool.winner === "NO" ? 0 : null;
  if (pool.lZero === 0n || pool.totalLpShares === 0n) return (pool.initialPriceBps === 0 ? 5_000 : pool.initialPriceBps) / 10_000;
  const tLeft = pool.endTs - pool.lastAccrualTs;
  if (tLeft <= 0) return null;
  const lEff = Number(pool.lZero) * Math.sqrt(tLeft);
  return bigPhi(Number(pool.reserveNo - pool.reserveYes) / lEff);
}

export type BuyQuote = {
  /** pm-AMM's 2% fee, taken from the USDC you pay. */
  fee: bigint;
  /** What trades on the curve: the amount less the fee. */
  net: bigint;
  /** About how many tokens of the side you get (each pays 1 mUSDC if that side wins). */
  output: bigint;
  priceBefore: number;
  /** The YES price after the bet. */
  priceAfter: number;
};

/**
 * What `amountIn` base units of mUSDC buys of `side` right now (the program's `UsdcToYes` / `UsdcToNo`): the pool is
 * accrued to `nowSecs` (same price, reserves scaled by sqrt of the time left), the 2% fee is taken off, and the net amount
 * moves along the curve. `null` when the market is not open, the amount is nothing, or the curve cannot take it.
 */
export function quoteBuy(pool: Pool, side: Winner, amountIn: bigint, nowSecs: number): BuyQuote | null {
  if (poolPhase(pool, nowSecs) !== "open" || amountIn <= 0n) return null;
  const tOld = pool.endTs - pool.lastAccrualTs;
  if (tOld <= 0) return null;
  const tEff = nowSecs > pool.lastAccrualTs ? pool.endTs - nowSecs : tOld;
  const scale = Math.sqrt(tEff / tOld);
  const x = (Number(pool.reserveYes) / Q48) * scale;
  const y = (Number(pool.reserveNo) / Q48) * scale;
  const lEff = (Number(pool.lZero) / Q48) * Math.sqrt(tEff);

  const fee = (amountIn * SWAP_FEE_BPS) / BPS;
  const net = amountIn - fee;
  if (net <= 0n) return null;
  const delta = Number(net);

  let xNew: number;
  let yNew: number;
  let gained: number;
  if (side === "YES") {
    yNew = y + delta;
    xNew = xFromY(yNew, lEff);
    gained = x - xNew;
  } else {
    xNew = x + delta;
    yNew = yFromX(xNew, lEff);
    gained = y - yNew;
  }
  const output = delta + gained;
  // Past |u| = 6 the bisection saturates: the estimate would be wrong, and the program's own range is narrower.
  const unReachable = side === "YES" ? yNew > lEff * 6 : xNew > lEff * 6;
  if (!Number.isFinite(output) || output < 1 || unReachable) return null;

  return {
    fee,
    net,
    output: BigInt(Math.floor(output)),
    priceBefore: bigPhi((y - x) / lEff),
    priceAfter: bigPhi((yNew - xNew) / lEff),
  };
}

/** The least a swap may give for its `quote` before the program refuses it (`min_output`): `SLIPPAGE_BPS` below the estimate. */
export function minOutputOf(output: bigint): bigint {
  return (output * (BPS - SLIPPAGE_BPS)) / BPS;
}

/** The wallet's tokens that a settled market pays 1 mUSDC each for (0 before it is settled). */
export function winningBalance(pool: Pool, yes: bigint, no: bigint): bigint {
  if (!pool.resolved) return 0n;
  return pool.winner === "YES" ? yes : pool.winner === "NO" ? no : 0n;
}

/** `32¢`, `<1¢` and `>99¢` at the ends, `–` when there is no price. */
export function centsLabel(price: number | null): string {
  if (price === null || !Number.isFinite(price)) return "–";
  if (price > 0 && price < 0.005) return "<1¢";
  if (price < 1 && price > 0.995) return ">99¢";
  return `${Math.round(price * 100)}¢`;
}

// ---------------------------------------------------------------------------
// Reading the chain

/** A featured runner's market: the slot and the pm-AMM market account the league stores for it. */
export type MarketRef = { slot: number; market: PublicKey };
export type MarketEntry = {
  slot: number;
  market: PublicKey;
  /** `null` when the account is missing or is not a pm-AMM market. */
  pool: Pool | null;
  /** The wallet's YES and NO tokens of this market (0 with no wallet). */
  yes: bigint;
  no: bigint;
};

const mintCache = new Map<string, { yesMint: PublicKey; noMint: PublicKey }>();

/** The YES and NO mints of a market: pm-AMM creates them at `["yes_mint", market]` and `["no_mint", market]`. */
export function marketMints(market: PublicKey): { yesMint: PublicKey; noMint: PublicKey } {
  const key = market.toBase58();
  let mints = mintCache.get(key);
  if (!mints) {
    const at = (seed: string) => PublicKey.findProgramAddressSync([Buffer.from(seed), market.toBuffer()], PM_AMM_PROGRAM_ID)[0];
    mints = { yesMint: at("yes_mint"), noMint: at("no_mint") };
    mintCache.set(key, mints);
  }
  return mints;
}

/** The u64 balance of a packed SPL token account (offset 64), 0 when the account does not exist (or is too short). */
function tokenAmount(data: Uint8Array | undefined): bigint {
  if (!data || data.length < 72) return 0n;
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).readBigUInt64LE(64);
}

/**
 * Every market and the wallet's YES and NO accounts of each, in ONE `getMultipleAccountsInfo` (at most 8 markets and
 * 16 token accounts). Without a wallet only the markets are read.
 */
export async function readMarkets(
  connection: Pick<Connection, "getMultipleAccountsInfo">,
  refs: MarketRef[],
  owner: PublicKey | null,
): Promise<MarketEntry[]> {
  if (refs.length === 0) return [];
  // The mints are only needed for a wallet's token accounts: a read without one (the stats page) derives nothing.
  const mints = owner ? refs.map((ref) => marketMints(ref.market)) : [];
  const keys = [
    ...refs.map((ref) => ref.market),
    ...(owner ? mints.flatMap((m) => [ataOf(owner, m.yesMint), ataOf(owner, m.noMint)]) : []),
  ];
  const infos = await connection.getMultipleAccountsInfo(keys, "confirmed");
  return refs.map((ref, i) => {
    const info = infos[i];
    return {
      slot: ref.slot,
      market: ref.market,
      pool: info ? decodePool(ref.market, info.data) : null,
      yes: owner ? tokenAmount(infos[refs.length + 2 * i]?.data) : 0n,
      no: owner ? tokenAmount(infos[refs.length + 2 * i + 1]?.data) : 0n,
    };
  });
}

/** What the league's `market_authority` account holds: pm-AMM's creator share of every bet (mUSDC) and the SOL left of its budget. */
export type MarketFees = {
  /** mUSDC base units in the authority's token account. */
  usdc: bigint;
  /** Lamports of the authority account itself. */
  lamports: number;
  /** The authority's mUSDC account exists, so `sweep_market_authority` can be given it (`sweepIx({ hasSource })`). */
  hasSource: boolean;
};

export async function readMarketFees(connection: Pick<Connection, "getMultipleAccountsInfo">, league: PublicKey): Promise<MarketFees> {
  const authority = marketAuthorityPda(league);
  const [account, source] = await connection.getMultipleAccountsInfo([authority, ataOf(authority)], "confirmed");
  return { usdc: tokenAmount(source?.data), lamports: account?.lamports ?? 0, hasSource: !!source };
}

// ---------------------------------------------------------------------------
// Amounts

export type ParsedAmount = { ok: true; units: bigint } | { ok: false; message: string | null };

/** An amount of mUSDC typed by a person (`5`, `2.50`, at most 6 decimals) in base units. Empty gives no message yet. */
export function parseMusdc(raw: string): ParsedAmount {
  const text = raw.trim();
  if (text === "") return { ok: false, message: null };
  const match = /^([0-9]+)(?:\.([0-9]{1,6}))?$/.exec(text);
  if (!match) return { ok: false, message: "Enter an amount like 5 or 2.50" };
  const units = BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0") || "0");
  if (units === 0n) return { ok: false, message: "Enter more than 0 mUSDC" };
  return { ok: true, units };
}

/** A token or mUSDC amount (base units, 6 decimals) for an estimate: two decimals, thousands separators. */
export function formatApprox(units: bigint): string {
  return (Number(units) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
