import { MINT, PROGRAM_ID, type LeagueView, type ProUpdate } from "@perpathon/client";
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  connection: undefined as unknown as {
    rpcEndpoint: string;
    getAccountInfo: ReturnType<typeof vi.fn>;
  },
  wallet: { publicKey: null as unknown },
  fetchLeague: vi.fn(),
  fetchAllLeagues: vi.fn(),
  usdcBalance: vi.fn(),
}));

vi.mock("@solana/wallet-adapter-react", () => ({
  useConnection: () => ({ connection: h.connection }),
  useWallet: () => h.wallet,
}));
vi.mock("@/lib/hooks/useProgram", () => ({ useProgram: () => ({ programId: PROGRAM_ID }) }));
vi.mock("@perpathon/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@perpathon/client")>()),
  fetchLeague: h.fetchLeague,
  fetchAllLeagues: h.fetchAllLeagues,
  usdcBalance: h.usdcBalance,
}));

import { parseClockUnixTimestamp, sampleChainOffset, sharedChainOffset, CLOCK_SAMPLES } from "@/lib/chainClock";
import { useChainClock } from "@/lib/hooks/useChainClock";
import { useLeague } from "@/lib/hooks/useLeague";
import { useLeagues } from "@/lib/hooks/useLeagues";
import { usePoll } from "@/lib/hooks/usePoll";
import { resetSharedPrice, usePrices } from "@/lib/hooks/usePrices";
import { useUsdcBalance } from "@/lib/hooks/useUsdcBalance";
/** A fetch Response without the stream machinery, which the fake timers cannot flush. */
const jsonResponse = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body }) as Response;

const LOCAL_NOW_MS = 1_800_000_000_500;
/** The chain says it is 7 s later than this machine's whole second. */
const CHAIN_SECS = 1_800_000_007;

function clockAccount(unixTimestamp: number) {
  const data = Buffer.alloc(40);
  data.writeBigInt64LE(BigInt(unixTimestamp), 32);
  return { data, executable: false, lamports: 1, owner: SYSVAR_CLOCK_PUBKEY };
}

const update = (sol = 100): ProUpdate => ({
  messageHex: "00",
  timestampUs: String(LOCAL_NOW_MS * 1000),
  prices: { SOL: sol, BTC: 100_000, ETH: 4_000 },
  feeds: {
    SOL: { price: String(sol * 1e8), exponent: -8 },
    BTC: { price: "10000000000000", exponent: -8 },
    ETH: { price: "400000000000", exponent: -8 },
  },
});

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(LOCAL_NOW_MS));
  h.connection = { rpcEndpoint: "http://stub.invalid", getAccountInfo: vi.fn(async () => clockAccount(CHAIN_SECS)) };
  h.wallet = { publicKey: null };
  h.fetchLeague.mockReset();
  h.fetchAllLeagues.mockReset();
  h.usdcBalance.mockReset();
  resetSharedPrice();
  fetchMock = vi.fn(async () => jsonResponse(update()));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Lets resolved promises settle. */
const flush = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

describe("usePoll", () => {
  it("loads at once and then every interval, and stops on unmount", async () => {
    const load = vi.fn(async () => load.mock.calls.length);
    const { result, unmount } = renderHook(() => usePoll("k", load, 2_000));
    expect(result.current.loading).toBe(true);
    await flush();
    expect(result.current).toMatchObject({ data: 1, loading: false, error: null });
    await advance(2_000);
    expect(result.current.data).toBe(2);
    await advance(4_000);
    expect(load).toHaveBeenCalledTimes(4);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
    await advance(10_000);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it("never overlaps two calls, and waits an interval after one finishes", async () => {
    let release: (n: number) => void = () => {};
    const load = vi.fn(() => new Promise<number>((resolve) => (release = resolve)));
    renderHook(() => usePoll("k", load, 2_000));
    await advance(10_000);
    expect(load).toHaveBeenCalledTimes(1); // still waiting for the first
    release(1);
    await flush();
    await advance(1_999);
    expect(load).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps the last data when a poll fails, reports the error, and clears it on the next success", async () => {
    const load = vi.fn<() => Promise<string>>().mockResolvedValueOnce("a").mockRejectedValueOnce(new Error("rpc down")).mockResolvedValue("c");
    const { result } = renderHook(() => usePoll("k", load, 1_000));
    await flush();
    expect(result.current.data).toBe("a");
    await advance(1_000);
    expect(result.current.data).toBe("a");
    expect(result.current.error?.message).toBe("rpc down");
    await advance(1_000);
    expect(result.current).toMatchObject({ data: "c", error: null });
  });

  it("starts over on a new key and does nothing with a null key", async () => {
    const load = vi.fn(async () => "x");
    const { result, rerender } = renderHook(({ k }: { k: string | null }) => usePoll(k, load, 1_000), { initialProps: { k: null as string | null } });
    await advance(5_000);
    expect(load).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(false);
    rerender({ k: "a" });
    expect(result.current.loading).toBe(true);
    await flush();
    expect(result.current.data).toBe("x");
    rerender({ k: "b" });
    expect(result.current.data).toBeNull(); // the old key's data is not shown under the new key
    await flush();
    expect(result.current.data).toBe("x");
  });

  it("ignores a result that arrives after unmount", async () => {
    let release: (n: number) => void = () => {};
    const load = vi.fn(() => new Promise<number>((resolve) => (release = resolve)));
    const { unmount } = renderHook(() => usePoll("k", load, 1_000));
    unmount();
    release(1);
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    await advance(5_000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("pauses while the tab is hidden and polls at once when it is shown", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const load = vi.fn(async () => 1);
    renderHook(() => usePoll("k", load, 1_000));
    await advance(5_000);
    expect(load).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(load).toHaveBeenCalledTimes(1);
    hidden.mockRestore();
  });

  it("refresh() polls now without starting a second timer chain", async () => {
    const load = vi.fn(async () => load.mock.calls.length);
    const { result } = renderHook(() => usePoll("k", load, 2_000));
    await flush();
    await act(async () => void (await result.current.refresh()));
    expect(result.current.data).toBe(2);
    await advance(2_000);
    expect(load).toHaveBeenCalledTimes(3);
    await advance(2_000);
    expect(load).toHaveBeenCalledTimes(4); // one chain: one call per interval
  });
});

describe("the chain clock", () => {
  it("reads unix_timestamp from the Clock sysvar data", () => {
    expect(parseClockUnixTimestamp(clockAccount(1_800_000_007).data)).toBe(1_800_000_007);
    expect(() => parseClockUnixTimestamp(new Uint8Array(39))).toThrow(/too short/);
  });

  it("estimates the offset as the largest of the recent samples (every error reads low)", async () => {
    const connection = { getAccountInfo: vi.fn() };
    const offsets: number[] = [];
    // the machine's clock reads 500 ms past a second, so a chain clock 6 s on reads 5.5 s ahead and 7 s on reads 6.5 s
    for (const chainSecs of [1_800_000_006, 1_800_000_007, 1_800_000_006]) {
      connection.getAccountInfo.mockResolvedValueOnce(clockAccount(chainSecs));
      offsets.push(await sampleChainOffset(connection, () => LOCAL_NOW_MS));
    }
    expect(offsets).toEqual([5_500, 6_500, 6_500]);
  });

  it("forgets samples older than the window", async () => {
    const connection = { getAccountInfo: vi.fn() };
    connection.getAccountInfo.mockResolvedValueOnce(clockAccount(1_800_000_009));
    await sampleChainOffset(connection, () => LOCAL_NOW_MS); // an outlier: 8.5 s
    for (let i = 0; i < CLOCK_SAMPLES; i++) {
      connection.getAccountInfo.mockResolvedValueOnce(clockAccount(1_800_000_007));
    }
    let last = 0;
    for (let i = 0; i < CLOCK_SAMPLES; i++) last = await sampleChainOffset(connection, () => LOCAL_NOW_MS);
    expect(last).toBe(6_500);
  });

  it("shares one read between callers within 2 s", async () => {
    const connection = { getAccountInfo: vi.fn(async () => clockAccount(CHAIN_SECS)) };
    let now = 0;
    await Promise.all([sharedChainOffset(connection, () => now), sharedChainOffset(connection, () => now)]);
    expect(connection.getAccountInfo).toHaveBeenCalledTimes(1);
    now = 2_000;
    await sharedChainOffset(connection, () => now);
    expect(connection.getAccountInfo).toHaveBeenCalledTimes(2);
  });

  it("useChainClock gives the cluster's time: the local clock plus the offset", async () => {
    const { result, unmount } = renderHook(() => useChainClock());
    expect(result.current.synced).toBe(false);
    expect(result.current.nowMs()).toBe(LOCAL_NOW_MS); // the local clock until the first read
    await flush();
    expect(result.current.synced).toBe(true);
    expect(result.current.offsetMs).toBe(6_500);
    expect(result.current.nowMs()).toBe(LOCAL_NOW_MS + 6_500);
    expect(result.current.nowSecs()).toBe(CHAIN_SECS);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps nowMs's identity while the offset is unchanged, and re-reads every 5 s", async () => {
    const { result } = renderHook(() => useChainClock());
    await flush();
    const first = result.current.nowMs;
    await advance(5_000);
    expect(h.connection.getAccountInfo).toHaveBeenCalledTimes(2);
    expect(result.current.nowMs).toBe(first);
  });

  it("ticks when asked to, and clears its interval on unmount", async () => {
    let renders = 0;
    const { unmount } = renderHook(() => {
      renders++;
      return useChainClock({ tickMs: 1_000 });
    });
    await flush();
    const before = renders;
    for (let i = 0; i < 3; i++) await advance(1_000); // one act each: React batches the updates inside one
    expect(renders - before).toBeGreaterThanOrEqual(3);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is not synced if the sysvar cannot be read", async () => {
    h.connection.getAccountInfo.mockRejectedValue(new Error("down"));
    const { result } = renderHook(() => useChainClock());
    await flush();
    expect(result.current.synced).toBe(false);
  });
});

describe("usePrices", () => {
  it("polls /api/price every 2 s and gives prices and e6 marks", async () => {
    const { result, unmount } = renderHook(() => usePrices());
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/price");
    expect(result.current.prices).toEqual({ SOL: 100, BTC: 100_000, ETH: 4_000 });
    expect(result.current.marks).toEqual({ SOL: 100_000_000n, BTC: 100_000_000_000n, ETH: 4_000_000_000n });
    await advance(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    await advance(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("serves any number of components with one request per poll", async () => {
    renderHook(() => usePrices());
    renderHook(() => usePrices());
    renderHook(() => usePrices());
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows every component the same update, whatever interval each polls at", async () => {
    const fast = renderHook(() => usePrices()); // the race page: every 2 s
    const slow = renderHook(() => usePrices(5_000)); // the header strip
    await flush();
    expect(fast.result.current.prices?.SOL).toBe(100);
    expect(slow.result.current.prices?.SOL).toBe(100);
    fetchMock.mockResolvedValue(jsonResponse(update(101)));
    await advance(2_000); // only the fast poll is due
    expect(fast.result.current.prices?.SOL).toBe(101);
    expect(slow.result.current.prices?.SOL).toBe(101);
    expect(slow.result.current.marks).toEqual(fast.result.current.marks);
  });

  it("never lets an older reply replace a newer one", async () => {
    const { result } = renderHook(() => usePrices());
    await flush();
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...update(90), timestampUs: String(LOCAL_NOW_MS * 1000 - 5_000_000) }));
    await advance(2_000);
    expect(result.current.prices?.SOL).toBe(100);
  });

  it("keeps the last prices when a poll fails and does not share the failure", async () => {
    const { result } = renderHook(() => usePrices());
    await flush();
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "x" }, 502));
    await advance(2_000);
    expect(result.current.error?.message).toBe("Prices are unavailable, try again");
    expect(result.current.prices?.SOL).toBe(100);
    fetchMock.mockResolvedValueOnce(jsonResponse(update(101)));
    await advance(2_000);
    expect(result.current.error).toBeNull();
    expect(result.current.prices?.SOL).toBe(101);
  });
});

describe("useLeague and useLeagues", () => {
  const league = { status: "LIVE", players: [], playerCount: 0, mint: MINT } as unknown as LeagueView;
  const address = Keypair.generate().publicKey;

  it("polls the league every 2 s with marks and the chain's time", async () => {
    h.fetchLeague.mockResolvedValue(league);
    const { result, unmount } = renderHook(() => useLeague(address));
    expect(result.current.league).toBeNull();
    expect(result.current.loading).toBe(true);
    await flush();
    expect(result.current.league).toBe(league);
    expect(h.fetchLeague.mock.calls[0]![1].equals(address)).toBe(true);
    expect(result.current.marks?.SOL).toBe(100_000_000n);
    expect(result.current.now).toBe(CHAIN_SECS);
    expect(result.current.notFound).toBe(false);
    await advance(2_000);
    expect(h.fetchLeague).toHaveBeenCalledTimes(2);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts the address as a string, and reports a missing account as notFound", async () => {
    h.fetchLeague.mockResolvedValue(null);
    const { result } = renderHook(() => useLeague(address.toBase58()));
    await flush();
    expect(result.current.league).toBeNull();
    expect(result.current.notFound).toBe(true);
    expect(result.current.loading).toBe(false);
  });

  it("treats something that is not a public key as not found, without reading", async () => {
    const { result } = renderHook(() => useLeague("not-a-key"));
    await flush();
    expect(result.current.notFound).toBe(true);
    expect(h.fetchLeague).not.toHaveBeenCalled();
  });

  it("does nothing without an address, and surfaces read errors", async () => {
    const off = renderHook(() => useLeague(null));
    await advance(5_000);
    expect(h.fetchLeague).not.toHaveBeenCalled();
    expect(off.result.current.notFound).toBe(false);
    off.unmount();

    h.fetchLeague.mockRejectedValue(new Error("rpc down"));
    const { result } = renderHook(() => useLeague(address));
    await flush();
    expect(result.current.error?.message).toBe("rpc down");
    expect(result.current.notFound).toBe(false);
  });

  it("useLeagues lists every league, polling every 5 s", async () => {
    const entries = [{ address, league }];
    h.fetchAllLeagues.mockResolvedValue(entries);
    const { result, unmount } = renderHook(() => useLeagues());
    await flush();
    expect(result.current.leagues).toEqual(entries);
    await advance(5_000);
    expect(h.fetchAllLeagues).toHaveBeenCalledTimes(2);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("useLeagues and a league on another token", () => {
  it("leaves out a league whose buy-in is not the official mUSDC: anyone can make one with any pot", async () => {
    const real = { address: Keypair.generate().publicKey, league: { status: "LIVE", players: [], playerCount: 0, mint: MINT } as unknown as LeagueView };
    const fake = { address: Keypair.generate().publicKey, league: { status: "LIVE", players: [], playerCount: 0, mint: Keypair.generate().publicKey } as unknown as LeagueView };
    h.fetchAllLeagues.mockResolvedValue([fake, real]);
    const { result, unmount } = renderHook(() => useLeagues());
    await flush();
    expect(result.current.leagues).toEqual([real]);
    unmount();
  });
});

describe("useUsdcBalance", () => {
  it("has no balance without a wallet, and does not read", async () => {
    const { result } = renderHook(() => useUsdcBalance());
    await advance(10_000);
    expect(result.current.balance).toBeNull();
    expect(h.usdcBalance).not.toHaveBeenCalled();
  });

  it("reads the connected wallet's mUSDC every 5 s", async () => {
    const owner = new PublicKey(new Uint8Array(32).fill(9));
    h.wallet = { publicKey: owner };
    h.usdcBalance.mockResolvedValue(12_500_000n);
    const { result, unmount } = renderHook(() => useUsdcBalance());
    await flush();
    expect(result.current.balance).toBe(12_500_000n);
    expect(h.usdcBalance.mock.calls[0]![1].equals(owner)).toBe(true);
    h.usdcBalance.mockResolvedValue(2_500_000n);
    await act(async () => void (await result.current.refresh()));
    expect(result.current.balance).toBe(2_500_000n);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
