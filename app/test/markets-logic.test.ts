// @vitest-environment node
import { PM_AMM_PROGRAM_ID, PROGRAM_ID, ataOf } from "@perpathon/client";
import { Keypair } from "@solana/web3.js";
import { describe, expect, it, vi } from "vitest";
import {
  SLIPPAGE_BPS,
  SWAP_FEE_BPS,
  centsLabel,
  decodePool,
  marketMints,
  minOutputOf,
  poolPhase,
  quoteBuy,
  readMarkets,
  winningBalance,
  yesPrice,
} from "@/lib/markets";
import { UserFacingError, toUserFacing } from "@/lib/tx";
import { DURATION, T0, marketAccountData, poolFixture, tokenAccountData } from "./markets-fixtures";

const NOW = T0 + 60;

describe("pm-AMM pool: decoding", () => {
  it("decodes the Market account the way the IDL lays it out", async () => {
    const pool = poolFixture({ marketId: 7n });
    const decoded = decodePool(pool.market, await marketAccountData(pool));
    expect(decoded).not.toBeNull();
    expect(decoded!.marketId).toBe(7n);
    expect(decoded!.market.equals(pool.market)).toBe(true);
    expect(decoded!.yesMint.equals(pool.yesMint)).toBe(true);
    expect(decoded!.noMint.equals(pool.noMint)).toBe(true);
    expect(decoded!.endTs).toBe(T0 + DURATION);
    expect(decoded!.lastAccrualTs).toBe(T0);
    expect([decoded!.lZero, decoded!.reserveYes, decoded!.reserveNo]).toEqual([pool.lZero, pool.reserveYes, pool.reserveNo]);
    expect(decoded!.totalLpShares).toBe(pool.totalLpShares);
    expect(decoded!.resolved).toBe(false);
    expect(decoded!.winner).toBeNull();
    expect(decoded!.initialPriceBps).toBe(3200);
  });

  it("reads winning_side as 0 unresolved, 1 YES, 2 NO (not the Side enum)", async () => {
    const yes = poolFixture({ resolved: true, winner: "YES" });
    const no = poolFixture({ resolved: true, winner: "NO" });
    expect(decodePool(yes.market, await marketAccountData(yes))).toMatchObject({ resolved: true, winner: "YES" });
    expect(decodePool(no.market, await marketAccountData(no))).toMatchObject({ resolved: true, winner: "NO" });
  });

  it("gives null for an account that is not a pm-AMM market", () => {
    expect(decodePool(Keypair.generate().publicKey, Buffer.alloc(443))).toBeNull();
    expect(decodePool(Keypair.generate().publicKey, Buffer.from("not a market"))).toBeNull();
  });
});

describe("pm-AMM pool: YES price, P = Phi((y - x) / L_eff)", () => {
  it("reads 32 cents from a pool seeded at 32% (50 mUSDC)", () => {
    expect(yesPrice(poolFixture({ price: 0.32 }), NOW)).toBeCloseTo(0.32, 6);
  });

  it("reads 50 cents when the reserves are equal, and 90 cents from a 90% pool", () => {
    expect(yesPrice(poolFixture({ price: 0.5 }), NOW)).toBeCloseTo(0.5, 6);
    expect(yesPrice(poolFixture({ price: 0.9 }), NOW)).toBeCloseTo(0.9, 6);
  });

  it("does not depend on when you look: the program's accrual keeps the price and shrinks the reserves", () => {
    const before = poolFixture({ price: 0.32 });
    // 600 s later the program has accrued: same price, reserves and L_eff scaled by sqrt(T_left / T_before).
    const scale = Math.sqrt((DURATION - 600) / DURATION);
    const after: typeof before = {
      ...before,
      lastAccrualTs: T0 + 600,
      reserveYes: BigInt(Math.round(Number(before.reserveYes) * scale)),
      reserveNo: BigInt(Math.round(Number(before.reserveNo) * scale)),
    };
    expect(yesPrice(after, T0 + 700)).toBeCloseTo(yesPrice(before, T0 + 100)!, 6);
    expect(yesPrice(before, T0 + 100)).toBeCloseTo(yesPrice(before, T0 + 2_000)!, 12);
  });

  it("is exactly 1 or 0 once resolved", () => {
    expect(yesPrice(poolFixture({ resolved: true, winner: "YES" }), NOW)).toBe(1);
    expect(yesPrice(poolFixture({ resolved: true, winner: "NO" }), NOW)).toBe(0);
  });

  it("shows the opening price before anyone has put liquidity in (0 bps means 50%)", () => {
    expect(yesPrice(poolFixture({ seeded: false, initialPriceBps: 3200 }), NOW)).toBeCloseTo(0.32, 12);
    expect(yesPrice(poolFixture({ seeded: false, initialPriceBps: 0 }), NOW)).toBeCloseTo(0.5, 12);
  });

  it("has no price once the pool was drained at expiry", () => {
    const drained = { ...poolFixture(), lastAccrualTs: T0 + DURATION, reserveYes: 0n, reserveNo: 0n };
    expect(yesPrice(drained, T0 + DURATION + 5)).toBeNull();
  });

  it("names the phase of the market", () => {
    expect(poolPhase(poolFixture(), NOW)).toBe("open");
    expect(poolPhase(poolFixture({ seeded: false }), NOW)).toBe("unseeded");
    expect(poolPhase(poolFixture(), T0 + DURATION)).toBe("closed");
    expect(poolPhase(poolFixture({ resolved: true, winner: "NO" }), T0 + DURATION + 10)).toBe("resolved");
  });

  it("formats the price in cents", () => {
    expect(centsLabel(0.32)).toBe("32¢");
    expect(centsLabel(0.815)).toBe("82¢");
    expect(centsLabel(0.001)).toBe("<1¢");
    expect(centsLabel(0.999)).toBe(">99¢");
    expect(centsLabel(null)).toBe("–");
  });
});

describe("pm-AMM swap quote (client estimate of the program's USDC-in swap)", () => {
  it("matches what the program paid on devnet-state fixtures: 10 mUSDC on a 32% pool seeded with 50 gave 25,495,321 YES", () => {
    const quote = quoteBuy(poolFixture({ price: 0.32 }), "YES", 10_000_000n, T0)!;
    expect(quote.fee).toBe(200_000n); // 2% of the USDC leg
    expect(quote.net).toBe(9_800_000n);
    // The Rust test (task-8 report) saw 25,495,321; the float estimate differs by under one token.
    expect(Number(quote.output)).toBeGreaterThanOrEqual(25_495_319);
    expect(Number(quote.output)).toBeLessThanOrEqual(25_495_323);
    expect(quote.priceBefore).toBeCloseTo(0.32, 6);
    expect(quote.priceAfter).toBeGreaterThan(quote.priceBefore);
  });

  it("buying NO is the mirror image: a 68% pool gives the same tokens as a 32% pool buying YES", () => {
    const yes = quoteBuy(poolFixture({ price: 0.32 }), "YES", 10_000_000n, T0)!;
    const no = quoteBuy(poolFixture({ price: 0.68 }), "NO", 10_000_000n, T0)!;
    expect(Math.abs(Number(no.output - yes.output))).toBeLessThanOrEqual(3);
    expect(no.priceAfter).toBeLessThan(no.priceBefore);
  });

  it("costs more per token the more you buy (price impact)", () => {
    const pool = poolFixture({ price: 0.5 });
    const small = quoteBuy(pool, "YES", 1_000_000n, T0)!;
    const big = quoteBuy(pool, "YES", 20_000_000n, T0)!;
    expect(Number(small.output) / 980_000).toBeGreaterThan(Number(big.output) / 19_600_000);
  });

  it("scales with the effective liquidity left: later in the market the same bet buys fewer tokens", () => {
    const pool = poolFixture({ price: 0.32 });
    const early = quoteBuy(pool, "YES", 10_000_000n, T0)!;
    const late = quoteBuy(pool, "YES", 10_000_000n, T0 + 1_200)!; // half the time left: L_eff x sqrt(1/2)
    expect(Number(late.output)).toBeLessThan(Number(early.output));
    expect(late.priceBefore).toBeCloseTo(early.priceBefore, 6);
  });

  it("has no quote for a closed, empty or unfunded market, a zero amount, or a bet the curve cannot take", () => {
    expect(quoteBuy(poolFixture(), "YES", 10_000_000n, T0 + DURATION)).toBeNull();
    expect(quoteBuy(poolFixture({ seeded: false }), "YES", 10_000_000n, T0)).toBeNull();
    expect(quoteBuy(poolFixture({ resolved: true, winner: "YES" }), "YES", 10_000_000n, T0)).toBeNull();
    expect(quoteBuy(poolFixture(), "YES", 0n, T0)).toBeNull();
    expect(quoteBuy(poolFixture(), "YES", 1_000_000_000_000n, T0)).toBeNull();
  });

  it("derives the slippage floor from the quote: 2% below it, rounded down", () => {
    expect(SWAP_FEE_BPS).toBe(200n);
    expect(SLIPPAGE_BPS).toBe(200n);
    expect(minOutputOf(25_495_321n)).toBe(24_985_414n);
    expect(minOutputOf(1n)).toBe(0n);
  });
});

describe("what a wallet holds", () => {
  it("counts the winning side's tokens only", () => {
    const yes = poolFixture({ resolved: true, winner: "YES" });
    const no = poolFixture({ resolved: true, winner: "NO" });
    expect(winningBalance(yes, 5n, 9n)).toBe(5n);
    expect(winningBalance(no, 5n, 9n)).toBe(9n);
    expect(winningBalance(poolFixture(), 5n, 9n)).toBe(0n);
  });
});

describe("reading the markets of a league in one call", () => {
  it("asks for the markets and the wallet's YES and NO accounts together, and decodes both", async () => {
    const a = poolFixture({ marketId: 11n });
    const b = poolFixture({ marketId: 12n, price: 0.7 });
    const owner = Keypair.generate().publicKey;
    const accounts = new Map([
      [a.market.toBase58(), await marketAccountData(a)],
      [b.market.toBase58(), await marketAccountData(b)],
      [ataOf(owner, a.yesMint).toBase58(), tokenAccountData(25_000_000n)],
      [ataOf(owner, b.noMint).toBase58(), tokenAccountData(4_000_000n)],
    ]);
    const getMultipleAccountsInfo = vi.fn(async (keys: unknown[]) =>
      (keys as { toBase58(): string }[]).map((key) => {
        const data = accounts.get(key.toBase58());
        return data ? { data, lamports: 1, owner: PM_AMM_PROGRAM_ID, executable: false } : null;
      }),
    );
    const entries = await readMarkets({ getMultipleAccountsInfo } as never, [{ slot: 0, market: a.market }, { slot: 3, market: b.market }], owner);
    expect(getMultipleAccountsInfo).toHaveBeenCalledTimes(1);
    expect(getMultipleAccountsInfo.mock.calls[0]![0]).toHaveLength(6);
    expect(entries.map((e) => [e.slot, e.pool?.marketId, e.yes, e.no])).toEqual([
      [0, 11n, 25_000_000n, 0n],
      [3, 12n, 0n, 4_000_000n],
    ]);
  });

  it("reads a held balance without Buffer's BigInt methods (the browser's Buffer polyfill has none)", async () => {
    const a = poolFixture({ marketId: 41n });
    const owner = Keypair.generate().publicKey;
    const accounts = new Map([
      [a.market.toBase58(), await marketAccountData(a)],
      [ataOf(owner, a.yesMint).toBase58(), tokenAccountData(127_722_194n)],
    ]);
    const getMultipleAccountsInfo = async (keys: unknown[]) =>
      (keys as { toBase58(): string }[]).map((key) => {
        const data = accounts.get(key.toBase58());
        return data ? { data, lamports: 1, owner: PM_AMM_PROGRAM_ID, executable: false } : null;
      });
    const proto = Buffer.prototype as unknown as Record<string, unknown>;
    const saved = Object.getOwnPropertyDescriptor(proto, "readBigUInt64LE")!;
    Object.defineProperty(proto, "readBigUInt64LE", { value: undefined, configurable: true });
    try {
      const entries = await readMarkets({ getMultipleAccountsInfo } as never, [{ slot: 0, market: a.market }], owner);
      expect(entries.map((e) => [e.yes, e.no])).toEqual([[127_722_194n, 0n]]);
    } finally {
      Object.defineProperty(proto, "readBigUInt64LE", saved);
    }
  });

  it("reads only the markets when no wallet is connected, and survives a missing account", async () => {
    const a = poolFixture({ marketId: 21n });
    const missing = poolFixture({ marketId: 22n });
    const getMultipleAccountsInfo = vi.fn(async (keys: unknown[]) =>
      Promise.all((keys as { equals(o: unknown): boolean }[]).map(async (key) => (key.equals(a.market) ? { data: await marketAccountData(a) } : null))),
    );
    const entries = await readMarkets({ getMultipleAccountsInfo } as never, [{ slot: 1, market: a.market }, { slot: 2, market: missing.market }], null);
    expect(getMultipleAccountsInfo.mock.calls[0]![0]).toHaveLength(2);
    expect(entries.map((e) => [e.slot, e.pool !== null, e.yes, e.no])).toEqual([
      [1, true, 0n, 0n],
      [2, false, 0n, 0n],
    ]);
  });

  it("derives the YES and NO mints from the market address alone (so one read is enough)", () => {
    const pool = poolFixture({ marketId: 31n });
    const mints = marketMints(pool.market);
    expect(mints.yesMint.equals(pool.yesMint)).toBe(true);
    expect(mints.noMint.equals(pool.noMint)).toBe(true);
  });
});

// ---- errors of the program that failed ----
describe("a pm-AMM failure is explained as pm-AMM's, not as Perpathon's error with the same number", () => {
  const failure = (program: { toBase58(): string }, hex: string, name = "") =>
    Object.assign(new Error(`Transaction simulation failed: Error processing Instruction 5: custom program error: 0x${hex}`), {
      logs: [
        `Program ${program.toBase58()} invoke [1]`,
        `Program log: AnchorError thrown in programs/pm_amm. Error Code: ${name}. Error Number: ${parseInt(hex, 16)}.`,
        `Program ${program.toBase58()} failed: custom program error: 0x${hex}`,
      ],
    });

  it("maps swap slippage, closed and settled markets to plain copy", () => {
    expect(toUserFacing(failure(PM_AMM_PROGRAM_ID, "1777", "SlippageExceeded")).message).toBe("The price moved before your bet went through, try again");
    expect(toUserFacing(failure(PM_AMM_PROGRAM_ID, "1772", "MarketExpired")).message).toBe("Betting on this market has closed");
    expect(toUserFacing(failure(PM_AMM_PROGRAM_ID, "1770", "MarketAlreadyResolved")).message).toBe("This market has already been settled");
    expect(toUserFacing(failure(PM_AMM_PROGRAM_ID, "1771", "MarketNotResolved")).message).toBe("This market is not settled yet");
    expect(toUserFacing(failure(PM_AMM_PROGRAM_ID, "1773", "MarketNotExpired")).message).toBe("This market has not closed yet, try again in a moment");
    expect(toUserFacing(failure(PM_AMM_PROGRAM_ID, "1774", "InsufficientLiquidity")).code).toBe("program");
  });

  it("does not take pm-AMM's 6000 for Perpathon's stale price (that would trigger a price retry)", () => {
    const e = toUserFacing(failure(PM_AMM_PROGRAM_ID, "1770"));
    expect(e.code).toBe("program");
    expect(e.message).not.toMatch(/prices/i);
  });

  it("does not take pm-AMM's 6007 for Perpathon's 'Checkpoint is not due yet'", () => {
    expect(toUserFacing(failure(PM_AMM_PROGRAM_ID, "1777")).message).not.toMatch(/checkpoint/i);
    // The same number from Perpathon itself keeps its own meaning.
    expect(toUserFacing(failure(PROGRAM_ID, "1777")).message).toBe("Checkpoint is not due yet");
  });

  it("says something safe for a pm-AMM code it has no copy for", () => {
    const e = toUserFacing(failure(PM_AMM_PROGRAM_ID, "17a0"));
    expect(e).toBeInstanceOf(UserFacingError);
    expect(e.message).toBe("Something went wrong, try again");
  });

  it("finds pm-AMM when Perpathon called it (the inner failure comes first in the log)", () => {
    const error = Object.assign(new Error("Transaction simulation failed: custom program error: 0x1773"), {
      logs: [
        `Program ${PROGRAM_ID.toBase58()} invoke [1]`,
        `Program ${PM_AMM_PROGRAM_ID.toBase58()} invoke [2]`,
        `Program ${PM_AMM_PROGRAM_ID.toBase58()} failed: custom program error: 0x1773`,
        `Program ${PROGRAM_ID.toBase58()} failed: custom program error: 0x1773`,
      ],
    });
    expect(toUserFacing(error).message).toBe("This market has not closed yet, try again in a moment");
  });
});
