import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/history/route";
import { HISTORY_TTL_MS, HistoryUnavailableError, getCandles, isMarket, isResolution, parseCandles, resetHistoryCache } from "@/lib/server/history";

const udf = (extra: Record<string, unknown> = {}) => ({
  s: "ok",
  t: [120, 60, 180],
  o: [2, 1, 3],
  h: [2.5, 1.5, 3.5],
  l: [1.5, 0.5, 2.5],
  c: [2.2, 1.2, 3.2],
  ...extra,
});
const answer = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

beforeEach(() => {
  resetHistoryCache();
  process.env.PYTH_API_KEY = "test-key-123";
});
afterEach(() => {
  delete process.env.PYTH_API_KEY;
  vi.restoreAllMocks();
});

describe("parseCandles", () => {
  it("turns a UDF answer into candles, oldest first", () => {
    expect(parseCandles(udf())).toEqual([
      { time: 60, open: 1, high: 1.5, low: 0.5, close: 1.2 },
      { time: 120, open: 2, high: 2.5, low: 1.5, close: 2.2 },
      { time: 180, open: 3, high: 3.5, low: 2.5, close: 3.2 },
    ]);
  });

  it("drops a repeated time, and treats no_data as no candles", () => {
    expect(parseCandles(udf({ t: [60, 60, 180] }))).toHaveLength(2);
    expect(parseCandles({ s: "no_data" })).toEqual([]);
  });

  it("refuses answers of the wrong shape", () => {
    for (const bad of [null, "x", { s: "error" }, udf({ c: [1] }), udf({ o: ["a", 1, 2] }), udf({ t: undefined })]) {
      expect(() => parseCandles(bad)).toThrow(HistoryUnavailableError);
    }
  });
});

describe("getCandles", () => {
  it("asks Pyth Pro with the key, for the right symbol and window", async () => {
    const fetch = answer(udf());
    const candles = await getCandles("SOL", "5", { fetch: fetch as never, now: () => 1_800_000_000_000 });
    expect(candles).toHaveLength(3);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("symbol=Crypto.SOL%2FUSD");
    expect(url).toContain("resolution=5");
    expect(url).toContain("to=1800000000");
    expect(url).toContain(`from=${1_800_000_000 - 150 * 300}`);
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer test-key-123");
  });

  it("serves a series from memory for a while, and asks again after", async () => {
    const fetch = answer(udf());
    let now = 1_000_000;
    await getCandles("BTC", "1", { fetch: fetch as never, now: () => now });
    await getCandles("BTC", "1", { fetch: fetch as never, now: () => now + 1_000 });
    expect(fetch).toHaveBeenCalledTimes(1);
    await getCandles("BTC", "1", { fetch: fetch as never, now: () => now + HISTORY_TTL_MS + 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
    await getCandles("ETH", "1", { fetch: fetch as never, now: () => now });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not keep a failure, and never puts the key or Pyth's words in the error", async () => {
    const failing = vi.fn(async () => new Response("denied for key test-key-123", { status: 401 }));
    const error = await getCandles("SOL", "1", { fetch: failing as never }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HistoryUnavailableError);
    expect((error as Error).message).not.toMatch(/test-key|denied/);
    const ok = answer(udf());
    await expect(getCandles("SOL", "1", { fetch: ok as never })).resolves.toHaveLength(3);
  });

  it("fails without a key", async () => {
    delete process.env.PYTH_API_KEY;
    await expect(getCandles("SOL", "1", { fetch: answer(udf()) as never })).rejects.toThrow("PYTH_API_KEY is not set");
  });
});

describe("GET /api/history", () => {
  const call = (query: string, ip = "9.9.9.9") => GET(new Request(`http://localhost/api/history?${query}`, { headers: { "x-forwarded-for": ip } }));

  it("checks market and resolution", async () => {
    expect((await call("market=DOGE")).status).toBe(400);
    expect((await call("market=SOL&resolution=7")).status).toBe(400);
    expect((await call("")).status).toBe(400);
  });

  it("answers 502 with a generic message when Pyth fails", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("boom", { status: 500 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await call("market=SOL&resolution=1", "8.8.8.8");
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "The chart is unavailable, try again" });
  });

  it("answers candles", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(udf())));
    const response = await call("market=SOL&resolution=1", "7.7.7.7");
    expect(response.status).toBe(200);
    expect(((await response.json()) as { candles: unknown[] }).candles).toHaveLength(3);
  });
});

describe("validators", () => {
  it("accept only the offered values", () => {
    expect(isMarket("SOL")).toBe(true);
    expect(isMarket("sol")).toBe(false);
    expect(isMarket(null)).toBe(false);
    expect(isResolution("15")).toBe(true);
    expect(isResolution("toString")).toBe(false);
  });
});
