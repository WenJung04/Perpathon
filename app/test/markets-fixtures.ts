// Pool fixtures for the survival-market tests. The reserves are built here from the pm-AMM paper's formulas
// (x = L(uP + phi(u) - u), y = L(uP + phi(u)), the program's `reserves_from_price`), independently of the code under test.
import { BorshAccountsCoder, BN, convertIdlToCamelCase, type Idl } from "@anchor-lang/core";
import { PM_AMM_IDL, PM_AMM_PROGRAM_ID, ataOf, pmAmmMarketAccounts, MINT, type LeagueView, type SlotView } from "@perpathon/client";
import { Keypair, PublicKey } from "@solana/web3.js";
import { Buffer } from "node:buffer";
import { vi } from "vitest";
import type { Pool } from "@/lib/markets";

const Q48 = 2 ** 48;
export const T0 = 1_800_000_000;
export const DURATION = 2_400;

const phi = (z: number) => Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
/** The program's Phi: Abramowitz and Stegun 7.1.26. */
export function bigPhi(z: number): number {
  if (z < -8) return 0;
  if (z > 8) return 1;
  const [a1, a2, a3, a4, a5, p] = [0.254829592, -0.284496736, 1.421413741, -1.453152027, 1.061405429, 0.3275911];
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + p * x);
  const erf = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1 + (z < 0 ? -1 : 1) * erf);
}
function inverse(p: number): number {
  let lo = -8;
  let hi = 8;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (bigPhi(mid) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Reserves (base units) of a pool seeded with `budget` mUSDC at `price`: the larger reserve equals the budget. */
export function reservesAtPrice(price: number, budget: number) {
  const u = inverse(price);
  const cy = u * price + phi(u);
  const cx = cy - u;
  const lEff = budget / Math.max(cx, cy);
  return { x: lEff * cx, y: lEff * cy, lEff };
}

const bits = (value: number) => BigInt(Math.round(value * Q48));

export type PoolOptions = {
  price?: number;
  budget?: number;
  marketId?: bigint;
  lastAccrualTs?: number;
  endTs?: number;
  resolved?: boolean;
  winner?: "YES" | "NO" | null;
  seeded?: boolean;
  initialPriceBps?: number;
};

/** A seeded pool at `price` as it stands at `lastAccrualTs` (default T0), ending `DURATION` s after T0. */
export function poolFixture(options: PoolOptions = {}): Pool {
  const { price = 0.32, budget = 50_000_000, marketId = 100n, lastAccrualTs = T0, endTs = T0 + DURATION, seeded = true } = options;
  const { x, y, lEff } = reservesAtPrice(price, budget);
  const tRemaining = endTs - lastAccrualTs;
  const accounts = pmAmmMarketAccounts(marketId);
  return {
    market: accounts.market,
    marketId,
    yesMint: accounts.yesMint,
    noMint: accounts.noMint,
    endTs,
    lastAccrualTs,
    lZero: seeded ? bits(lEff / Math.sqrt(tRemaining)) : 0n,
    reserveYes: seeded ? bits(x) : 0n,
    reserveNo: seeded ? bits(y) : 0n,
    totalLpShares: seeded ? bits(budget / 1e6) : 0n,
    resolved: options.resolved ?? false,
    winner: options.winner ?? null,
    initialPriceBps: options.initialPriceBps ?? 3200,
  };
}

const coder = new BorshAccountsCoder(convertIdlToCamelCase(PM_AMM_IDL as unknown as Idl));

/** The bytes of the pm-AMM `Market` account for `pool`, as the chain would hold them. */
export async function marketAccountData(pool: Pool): Promise<Buffer> {
  const name = Buffer.alloc(64);
  name.write("PRP1-S0");
  return coder.encode("market", {
    authority: Keypair.generate().publicKey,
    marketId: new BN(pool.marketId.toString()),
    collateralMint: MINT,
    yesMint: pool.yesMint,
    noMint: pool.noMint,
    vault: pmAmmMarketAccounts(pool.marketId).vault,
    startTs: new BN(T0 - 600),
    endTs: new BN(pool.endTs),
    lZero: new BN(pool.lZero.toString()),
    reserveYes: new BN(pool.reserveYes.toString()),
    reserveNo: new BN(pool.reserveNo.toString()),
    lastAccrualTs: new BN(pool.lastAccrualTs),
    cumYesPerShare: new BN(0),
    cumNoPerShare: new BN(0),
    totalYesDistributed: new BN(0),
    totalNoDistributed: new BN(0),
    totalLpShares: new BN(pool.totalLpShares.toString()),
    resolved: pool.resolved,
    winningSide: pool.winner === "YES" ? 1 : pool.winner === "NO" ? 2 : 0,
    bump: 254,
    name: Array.from(name),
    initialPriceBps: pool.initialPriceBps,
    group: PublicKey.default,
    unclaimedExcessYes: new BN(0),
    unclaimedExcessNo: new BN(0),
  });
}

/** A packed SPL token account holding `amount` (the layout is 165 bytes, the amount is a u64 at offset 64). */
export function tokenAccountData(amount: bigint): Buffer {
  const data = Buffer.alloc(165);
  data.writeBigUInt64LE(amount, 64);
  return data;
}


/** A FINISHED league of `slots.length` runners (pot 40 mUSDC, 5% fee) as the program would hold it. */
export const leagueView = (over: Partial<LeagueView> = {}, slots: Partial<SlotView>[] = []): LeagueView => {
  const players = slots.map(
    (s, index): SlotView => ({
      index,
      owner: Keypair.generate().publicKey,
      spectatorMarket: null,
      cash: 0n,
      finalEquity: 0n,
      stageNotional: 0n,
      positions: { SOL: { size: 0n, entry: 0n }, BTC: { size: 0n, entry: 0n }, ETH: { size: 0n, entry: 0n } },
      status: "ALIVE",
      outAtCheckpoint: 0,
      claimed: false,
      joinIndex: index,
      ...s,
    }),
  );
  return {
    creator: Keypair.generate().publicKey,
    mint: Keypair.generate().publicKey,
    leagueId: 1n,
    buyIn: 10_000_000n,
    pot: 40_000_000n,
    totalFinalEquity: 0n,
    tradeCount: 0n,
    volumeNotional: 0n,
    lastPriceTsUs: 0n,
    startTs: T0,
    checkpointInterval: 600,
    stageStartTs: T0,
    cutBps: 2500,
    maxLeverage: 20,
    maintBps: 250,
    creatorFeeBps: 500,
    numCheckpoints: 2,
    checkpointsDone: 2,
    playerCount: players.length,
    status: "FINISHED",
    creatorFeeClaimed: false,
    players,
    ...over,
  };
};

/**
 * A chain with just enough in it for the survival-market hooks: `getMultipleAccountsInfo` answers from a map, so a test
 * puts the pools, the wallet's token accounts and the market authority's account in it and counts the reads.
 */
export function fakeChain() {
  const accounts = new Map<string, { data: Buffer; lamports: number }>();
  const getMultipleAccountsInfo = vi.fn(async (keys: PublicKey[]) =>
    keys.map((key) => {
      const account = accounts.get(key.toBase58());
      return account ? { data: account.data, lamports: account.lamports, owner: PublicKey.default, executable: false } : null;
    }),
  );
  return {
    getMultipleAccountsInfo,
    connection: { rpcEndpoint: "http://stub", getMultipleAccountsInfo },
    async putPool(pool: Pool) {
      accounts.set(pool.market.toBase58(), { data: await marketAccountData(pool), lamports: 5_000_000 });
    },
    putTokens(owner: PublicKey, mint: PublicKey, amount: bigint) {
      accounts.set(ataOf(owner, mint).toBase58(), { data: tokenAccountData(amount), lamports: 2_039_280 });
    },
    putAccount(key: PublicKey, data: Buffer, lamports: number) {
      accounts.set(key.toBase58(), { data, lamports });
    },
    clear() {
      accounts.clear();
      getMultipleAccountsInfo.mockClear();
    },
  };
}

export { PM_AMM_PROGRAM_ID };
