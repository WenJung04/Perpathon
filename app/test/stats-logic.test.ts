// @vitest-environment node
import { PROGRAM_ID } from "@perpathon/client";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { describe, expect, it, vi } from "vitest";
import { aggregateStats, explorerUrl, marketRefsToRead, readMarketResults, type MarketResults } from "@/lib/stats";
import { leagueView, marketAccountData, poolFixture, T0 } from "./markets-fixtures";

type Entry = { address: PublicKey; league: ReturnType<typeof leagueView> };
const entry = (over: Parameters<typeof leagueView>[0] = {}, slots: Parameters<typeof leagueView>[1] = []): Entry => ({
  address: Keypair.generate().publicKey,
  league: leagueView(over, slots),
});
const key = () => Keypair.generate().publicKey;

describe("explorerUrl", () => {
  it("links an address on the devnet cluster", () => {
    const pk = key();
    expect(explorerUrl(pk)).toBe(`https://explorer.solana.com/address/${pk.toBase58()}?cluster=devnet`);
    expect(explorerUrl(PROGRAM_ID.toBase58())).toBe(`https://explorer.solana.com/address/${PROGRAM_ID.toBase58()}?cluster=devnet`);
  });
});

describe("aggregateStats: the League counters", () => {
  it("is all zeros with no races", () => {
    const stats = aggregateStats([], new Map());
    expect(stats.totals).toEqual({
      leagues: 0,
      byStatus: { REGISTRATION: 0, LIVE: 0, FINISHED: 0, CANCELLED: 0 },
      players: 0,
      wallets: 0,
      trades: 0n,
      volume: 0n,
      markets: 0,
      settledMarkets: 0,
    });
    expect(stats.races).toEqual([]);
    expect(stats.settled).toEqual([]);
  });

  it("sums leagues, players, trades and volume, and counts each status", () => {
    const entries = [
      entry({ status: "REGISTRATION", tradeCount: 0n, volumeNotional: 0n }, [{}, {}]),
      entry({ status: "LIVE", tradeCount: 7n, volumeNotional: 150_000_000_000n }, [{}, {}, {}]),
      entry({ status: "FINISHED", tradeCount: 31n, volumeNotional: 2_000_500_000n }, [{}, {}, {}, {}]),
      entry({ status: "FINISHED", tradeCount: 2n, volumeNotional: 10_000_000_000n }, [{}]),
      entry({ status: "CANCELLED" }, [{}]),
    ];
    const { totals } = aggregateStats(entries, new Map());
    expect(totals.leagues).toBe(5);
    expect(totals.byStatus).toEqual({ REGISTRATION: 1, LIVE: 1, FINISHED: 2, CANCELLED: 1 });
    expect(totals.players).toBe(11);
    expect(totals.trades).toBe(40n);
    expect(totals.volume).toBe(150_000_000_000n + 2_000_500_000n + 10_000_000_000n);
  });

  it("counts a wallet once however many races it joins", () => {
    const shared = key();
    const entries = [
      entry({}, [{ owner: shared }, {}]),
      entry({}, [{ owner: shared }, {}, {}]),
    ];
    const { totals } = aggregateStats(entries, new Map());
    expect(totals.players).toBe(5);
    expect(totals.wallets).toBe(4);
  });

  it("keeps bigint counters exact beyond 2^53", () => {
    const big = 2n ** 60n;
    const { totals } = aggregateStats([entry({ tradeCount: big, volumeNotional: big }), entry({ tradeCount: 1n, volumeNotional: 1n })], new Map());
    expect(totals.trades).toBe(big + 1n);
    expect(totals.volume).toBe(big + 1n);
  });
});

describe("aggregateStats: races", () => {
  it("lists every race newest start first, with its name, status text and counters", () => {
    const old = entry({ leagueId: 11n, status: "FINISHED", startTs: T0, tradeCount: 5n, volumeNotional: 7_000_000n }, [{}, {}]);
    const live = entry({ leagueId: 12n, status: "LIVE", startTs: T0 + 5000, numCheckpoints: 4, checkpointsDone: 1 }, [{}, {}, {}]);
    const open = entry({ leagueId: 13n, status: "REGISTRATION", startTs: T0 + 9000 }, [{}]);
    const { races } = aggregateStats([old, open, live], new Map());
    expect(races.map((r) => r.name)).toEqual(["Sprint 0013", "Sprint 0012", "Sprint 0011"]);
    expect(races.map((r) => r.address)).toEqual([open, live, old].map((e) => e.address.toBase58()));
    expect(races.map((r) => r.label)).toEqual(["Registration", "Live, checkpoint 2 of 4", "Finished"]);
    expect(races.map((r) => r.stage)).toEqual(["starting", "live", "finished"]);
    expect(races[2]).toMatchObject({ players: 2, trades: 5n, volume: 7_000_000n });
  });

  it("is stable for equal start times (by address)", () => {
    const a = entry({ startTs: T0 });
    const b = entry({ startTs: T0 });
    const first = aggregateStats([a, b], new Map()).races.map((r) => r.address);
    const second = aggregateStats([b, a], new Map()).races.map((r) => r.address);
    expect(first).toEqual(second);
  });

  it("counts a race's markets and how many are settled", () => {
    const m1 = key();
    const m2 = key();
    const e = entry({ status: "FINISHED" }, [{ spectatorMarket: m1 }, { spectatorMarket: m2 }, {}]);
    const results: MarketResults = new Map([
      [m1.toBase58(), { resolved: true, winner: "YES" }],
      [m2.toBase58(), { resolved: false, winner: null }],
    ]);
    const { races } = aggregateStats([e], results);
    expect(races[0]).toMatchObject({ markets: 2, settledMarkets: 1 });
  });
});

describe("aggregateStats: survival markets", () => {
  it("counts the markets created and settled, and lists the settled ones with their winner", () => {
    const [mA, mB, mC, mD] = [key(), key(), key(), key()];
    const runnerA = key();
    const runnerB = key();
    const finished = entry({ leagueId: 21n, status: "FINISHED", startTs: T0 }, [
      { spectatorMarket: mA, owner: runnerA, status: "SURVIVOR" },
      { spectatorMarket: mB, owner: runnerB, status: "CUT" },
      { spectatorMarket: mC },
    ]);
    const live = entry({ leagueId: 22n, status: "LIVE", startTs: T0 + 10 }, [{ spectatorMarket: mD }]);
    const results: MarketResults = new Map([
      [mA.toBase58(), { resolved: true, winner: "YES" }],
      [mB.toBase58(), { resolved: true, winner: "NO" }],
      [mC.toBase58(), null], // unreadable: neither settled nor an error
    ]);
    const { totals, settled } = aggregateStats([live, finished], results);
    expect(totals.markets).toBe(4);
    expect(totals.settledMarkets).toBe(2);
    expect(settled).toEqual([
      {
        market: mA.toBase58(),
        league: finished.address.toBase58(),
        leagueName: "Sprint 0021",
        slot: 0,
        runner: runnerA.toBase58(),
        winner: "YES",
      },
      {
        market: mB.toBase58(),
        league: finished.address.toBase58(),
        leagueName: "Sprint 0021",
        slot: 1,
        runner: runnerB.toBase58(),
        winner: "NO",
      },
    ]);
  });

  it("lists settled markets of newer races first, then by slot", () => {
    const [m1, m2, m3] = [key(), key(), key()];
    const older = entry({ leagueId: 31n, status: "FINISHED", startTs: T0 }, [{ spectatorMarket: m1 }]);
    const newer = entry({ leagueId: 32n, status: "FINISHED", startTs: T0 + 3600 }, [{ spectatorMarket: m2 }, { spectatorMarket: m3 }]);
    const done = { resolved: true, winner: "NO" as const };
    const results: MarketResults = new Map([
      [m1.toBase58(), done],
      [m2.toBase58(), done],
      [m3.toBase58(), done],
    ]);
    const { settled } = aggregateStats([older, newer], results);
    expect(settled.map((s) => s.market)).toEqual([m2, m3, m1].map((m) => m.toBase58()));
  });

  it("does not list a market as settled when only the league says it is over", () => {
    const m = key();
    const e = entry({ status: "FINISHED" }, [{ spectatorMarket: m }]);
    const { totals, settled } = aggregateStats([e], new Map());
    expect(totals.markets).toBe(1);
    expect(totals.settledMarkets).toBe(0);
    expect(settled).toEqual([]);
  });
});

describe("marketRefsToRead", () => {
  it("only asks about the markets of races that are over", () => {
    const [mReg, mLive, mFin, mCan] = [key(), key(), key(), key()];
    const entries = [
      entry({ status: "REGISTRATION" }, [{ spectatorMarket: mReg }]),
      entry({ status: "LIVE" }, [{ spectatorMarket: mLive }]),
      entry({ status: "FINISHED" }, [{ spectatorMarket: mFin }, {}]),
      entry({ status: "CANCELLED" }, [{ spectatorMarket: mCan }]),
    ];
    const refs = marketRefsToRead(entries);
    expect(refs.map((r) => r.market.toBase58()).sort()).toEqual([mFin, mCan].map((m) => m.toBase58()).sort());
    expect(refs.find((r) => r.market.equals(mFin))?.slot).toBe(0);
  });

  it("is empty when no race has a market", () => {
    expect(marketRefsToRead([entry({ status: "FINISHED" }, [{}, {}])])).toEqual([]);
  });
});

describe("readMarketResults", () => {
  it("reads each market once and reports resolved, winner, or null for a missing account", async () => {
    const yes = poolFixture({ marketId: 1n, resolved: true, winner: "YES" });
    const open = poolFixture({ marketId: 2n });
    const missing = key();
    const accounts = new Map<string, Buffer>([
      [yes.market.toBase58(), await marketAccountData(yes)],
      [open.market.toBase58(), await marketAccountData(open)],
    ]);
    const getMultipleAccountsInfo = vi.fn(async (keys: PublicKey[]) =>
      keys.map((k) => {
        const data = accounts.get(k.toBase58());
        return data ? { data, executable: false, lamports: 1, owner: key() } : null;
      }),
    );
    const results = await readMarketResults({ getMultipleAccountsInfo } as never, [
      { slot: 0, market: yes.market },
      { slot: 1, market: open.market },
      { slot: 2, market: missing },
    ]);
    expect(getMultipleAccountsInfo).toHaveBeenCalledTimes(1);
    expect(results.get(yes.market.toBase58())).toEqual({ resolved: true, winner: "YES" });
    expect(results.get(open.market.toBase58())).toEqual({ resolved: false, winner: null });
    expect(results.get(missing.toBase58())).toBeNull();
  });

  it("makes no request for no markets", async () => {
    const getMultipleAccountsInfo = vi.fn();
    expect((await readMarketResults({ getMultipleAccountsInfo } as never, [])).size).toBe(0);
    expect(getMultipleAccountsInfo).not.toHaveBeenCalled();
  });

  it("splits a large read into requests of at most 100 accounts", async () => {
    const refs = Array.from({ length: 205 }, (_, slot) => ({ slot, market: key() }));
    const sizes: number[] = [];
    const getMultipleAccountsInfo = vi.fn(async (keys: PublicKey[]) => {
      sizes.push(keys.length);
      return keys.map(() => null);
    });
    const results = await readMarketResults({ getMultipleAccountsInfo } as never, refs);
    expect(sizes).toEqual([100, 100, 5]);
    expect(results.size).toBe(205);
  });
});
