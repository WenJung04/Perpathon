// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAKE_KEY, FIXTURE_TS_US, jsonResponse, proBody } from "./pro-fixture";

vi.mock("@vercel/functions", () => ({ metric: vi.fn() }));

const GENERIC_502 = { error: "Prices are unavailable, try again" };
const SECOND_US = 1_000_000n;

type Route = typeof import("@/app/api/price/route");
type Library = typeof import("@/lib/server/pyth");

let metricMock: ReturnType<typeof vi.fn>;
let route: Route;
let library: Library;
let fetchMock: ReturnType<typeof vi.fn>;
let errorLog: ReturnType<typeof vi.spyOn>;
let warnLog: ReturnType<typeof vi.spyOn>;
let ipCounter = 0;

/** The clock the route sees: the Pro fixture's own moment, so `notBeforeUs` values are plausible. */
const FIXTURE_MS = Number(FIXTURE_TS_US / 1000n);

function get(query = "", ip?: string): Request {
  const headers = new Headers({ "x-forwarded-for": ip ?? `203.0.113.${(ipCounter = (ipCounter + 1) % 250)}` });
  return new Request(`http://localhost/api/price${query}`, { headers });
}

const metricCalls = () => metricMock.mock.calls.map(([name, value, tags]) => ({ name, value, tags }));
const outcomes = () => metricCalls().filter((c) => c.name === "price.fetch").map((c) => c.tags?.outcome);

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXTURE_MS + 100);
  process.env.PYTH_API_KEY = FAKE_KEY;
  delete process.env.PYTH_PRO_REST_URL;
  fetchMock = vi.fn(async () => jsonResponse(proBody()));
  vi.stubGlobal("fetch", fetchMock);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  warnLog = vi.spyOn(console, "warn").mockImplementation(() => {});
  metricMock = vi.mocked((await import("@vercel/functions")).metric);
  metricMock.mockClear();
  route = await import("@/app/api/price/route");
  library = await import("@/lib/server/pyth");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.PYTH_API_KEY;
  delete process.env.PYTH_PRO_REST_URL;
});

describe("GET /api/price", () => {
  it("answers 200 with a ProUpdate and asks Pyth with the key as a bearer token", async () => {
    const response = await route.GET(get());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const update = await response.json();
    expect(update.timestampUs).toBe(FIXTURE_TS_US.toString());
    expect(update.messageHex).toMatch(/^[0-9a-f]+$/);
    expect(update.prices.SOL).toBeGreaterThan(0);
    expect(update.prices.BTC).toBeGreaterThan(0);
    expect(update.prices.ETH).toBeGreaterThan(0);
    expect(update.feeds.SOL).toEqual({ price: "6701142690", exponent: -8 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://pyth-lazer.dourolabs.app/v1/latest_price");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${FAKE_KEY}`);
  });

  it("never lets the key into a success response, its headers, a log line or a metric", async () => {
    const response = await route.GET(get());
    const everything = JSON.stringify([await response.text(), [...response.headers.entries()], errorLog.mock.calls, warnLog.mock.calls, metricCalls()]);
    expect(everything).not.toContain(FAKE_KEY);
    expect(everything).not.toMatch(/PYTH_API_KEY/);
  });

  it("uses PYTH_PRO_REST_URL when it is set", async () => {
    process.env.PYTH_PRO_REST_URL = "https://pro.example.invalid/latest";
    await route.GET(get());
    expect(fetchMock.mock.calls[0]![0]).toBe("https://pro.example.invalid/latest");
  });

  describe("cache", () => {
    it("serves the same messageHex from the cache within 400 ms", async () => {
      const first = await (await route.GET(get())).json();
      fetchMock.mockImplementation(async () => jsonResponse(proBody(FIXTURE_TS_US + 5n * SECOND_US)));
      vi.setSystemTime(FIXTURE_MS + 100 + 399);
      const second = await (await route.GET(get())).json();
      expect(second.messageHex).toBe(first.messageHex);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outcomes()).toEqual(["ok", "cached"]);
    });

    it("refetches once the 400 ms are over", async () => {
      const first = await (await route.GET(get())).json();
      fetchMock.mockImplementation(async () => jsonResponse(proBody(FIXTURE_TS_US + SECOND_US)));
      vi.setSystemTime(FIXTURE_MS + 100 + 400);
      const second = await (await route.GET(get())).json();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(second.messageHex).not.toBe(first.messageHex);
      expect(second.timestampUs).toBe((FIXTURE_TS_US + SECOND_US).toString());
      expect(outcomes()).toEqual(["ok", "ok"]);
    });

    it("refetches when notBeforeUs is after the cached timestamp", async () => {
      await route.GET(get());
      fetchMock.mockImplementation(async () => jsonResponse(proBody(FIXTURE_TS_US + 2n * SECOND_US)));
      vi.setSystemTime(FIXTURE_MS + 100 + 50); // still inside the TTL
      const notBeforeUs = FIXTURE_TS_US + SECOND_US;
      const response = await route.GET(get(`?notBeforeUs=${notBeforeUs}`));
      expect(response.status).toBe(200);
      expect((await response.json()).timestampUs).toBe((FIXTURE_TS_US + 2n * SECOND_US).toString());
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("keeps serving the cache when notBeforeUs is not after the cached timestamp", async () => {
      await route.GET(get());
      vi.setSystemTime(FIXTURE_MS + 100 + 50);
      const equal = await route.GET(get(`?notBeforeUs=${FIXTURE_TS_US}`));
      const earlier = await route.GET(get(`?notBeforeUs=${FIXTURE_TS_US - SECOND_US}`));
      expect(equal.status).toBe(200);
      expect(earlier.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outcomes()).toEqual(["ok", "cached", "cached"]);
    });

    it("shares one upstream request between requests that arrive together", async () => {
      let release!: () => void;
      fetchMock.mockImplementation(
        () => new Promise<Response>((resolve) => (release = () => resolve(jsonResponse(proBody())))),
      );
      const pending = [route.GET(get()), route.GET(get()), route.GET(get())];
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      release();
      const responses = await Promise.all(pending);
      const updates = await Promise.all(responses.map((r) => r.json()));
      expect(new Set(updates.map((u) => u.messageHex)).size).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outcomes().sort()).toEqual(["cached", "cached", "ok"]);
    });

    it("does not cache a failure", async () => {
      fetchMock.mockImplementationOnce(async () => jsonResponse({ nope: true }, 401));
      expect((await route.GET(get())).status).toBe(502);
      const retry = await route.GET(get());
      expect(retry.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe("when Pyth fails", () => {
    it("turns a 401 into a generic 502 that echoes neither the key nor Pyth's body", async () => {
      const upstreamBody = `{"error":"unauthorized for key ${FAKE_KEY}","detail":"UPSTREAM-SECRET-DETAIL"}`;
      fetchMock.mockImplementation(async () => new Response(upstreamBody, { status: 401 }));
      const response = await route.GET(get());
      const text = await response.text();
      expect(response.status).toBe(502);
      expect(JSON.parse(text)).toEqual(GENERIC_502);
      expect(text).not.toContain(FAKE_KEY);
      expect(text).not.toContain("UPSTREAM-SECRET-DETAIL");
      expect(JSON.stringify([...response.headers.entries()])).not.toContain(FAKE_KEY);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(fetchMock).toHaveBeenCalledTimes(1); // a 4xx is not retried
    });

    it("never logs the key, even when Pyth echoes it", async () => {
      fetchMock.mockImplementation(async () => new Response(`bad key ${FAKE_KEY}`, { status: 401 }));
      await route.GET(get());
      expect(errorLog).toHaveBeenCalled();
      const logged = JSON.stringify([errorLog.mock.calls, warnLog.mock.calls]);
      expect(logged).not.toContain(FAKE_KEY);
      expect(logged).toContain("401");
    });

    it("answers 502 for a body that is not a signed price message", async () => {
      fetchMock.mockImplementation(async () => jsonResponse({ solana: { data: "abcd" } }));
      const response = await route.GET(get());
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual(GENERIC_502);
    });

    it("answers 502 after the retries for a network error", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
      vi.setSystemTime(FIXTURE_MS + 100);
      fetchMock.mockImplementation(async () => {
        throw new TypeError(`fetch failed for key ${FAKE_KEY}`);
      });
      const pending = route.GET(get());
      await vi.advanceTimersByTimeAsync(1_500);
      const response = await pending;
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual(GENERIC_502);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain(FAKE_KEY);
    });

    it("answers 502 without calling Pyth when the key is not configured", async () => {
      delete process.env.PYTH_API_KEY;
      const response = await route.GET(get());
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual(GENERIC_502);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(outcomes()).toEqual(["error"]);
    });
  });

  describe("input", () => {
    it.each(["abc", "-5", "1.5", "", "1e6", "99999999999999999999999"])("rejects notBeforeUs=%j with 400", async (value) => {
      const response = await route.GET(get(`?notBeforeUs=${value}`));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "notBeforeUs must be a time in microseconds" });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects a notBeforeUs that is further ahead than the route will wait", async () => {
      const farAhead = FIXTURE_TS_US + 60n * SECOND_US;
      const response = await route.GET(get(`?notBeforeUs=${farAhead}`));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "notBeforeUs is too far ahead" });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("rate limit", () => {
    it("allows 20 requests per 10 s per IP, then answers 429 with Retry-After", async () => {
      const ip = "198.51.100.7";
      for (let i = 0; i < 20; i++) expect((await route.GET(get("", ip))).status).toBe(200);
      const limited = await route.GET(get("", ip));
      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual({ error: "Too many requests, slow down" });
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(Number(limited.headers.get("retry-after"))).toBeLessThanOrEqual(10);
      expect(limited.headers.get("cache-control")).toBe("no-store");
      expect(outcomes().filter((o) => o === "limited")).toHaveLength(1);
    });

    it("counts each IP on its own", async () => {
      for (let i = 0; i < 20; i++) await route.GET(get("", "198.51.100.7"));
      expect((await route.GET(get("", "198.51.100.7"))).status).toBe(429);
      expect((await route.GET(get("", "198.51.100.8"))).status).toBe(200);
    });

    it("lets the IP back in once its window has passed", async () => {
      for (let i = 0; i < 21; i++) await route.GET(get("", "198.51.100.7"));
      vi.setSystemTime(FIXTURE_MS + 100 + 10_001);
      expect((await route.GET(get("", "198.51.100.7"))).status).toBe(200);
    });

    it("takes the client from x-real-ip first, then the first x-forwarded-for entry", async () => {
      const request = (headers: Record<string, string>) => new Request("http://localhost/api/price", { headers });
      for (let i = 0; i < 20; i++) await route.GET(request({ "x-real-ip": "192.0.2.1", "x-forwarded-for": `10.0.0.${i}` }));
      expect((await route.GET(request({ "x-real-ip": "192.0.2.1", "x-forwarded-for": "10.9.9.9" }))).status).toBe(429);
      for (let i = 0; i < 20; i++) await route.GET(request({ "x-forwarded-for": "192.0.2.2, 10.0.0.1" }));
      expect((await route.GET(request({ "x-forwarded-for": "192.0.2.2, 10.7.7.7" }))).status).toBe(429);
    });
  });

  describe("metrics", () => {
    it("reports price.fetch with an outcome tag and price.fetch_ms for each upstream call", async () => {
      await route.GET(get());
      vi.setSystemTime(FIXTURE_MS + 100 + 10);
      await route.GET(get());
      const calls = metricCalls();
      expect(calls).toContainEqual({ name: "price.fetch", value: 1, tags: { outcome: "ok" } });
      expect(calls).toContainEqual({ name: "price.fetch", value: 1, tags: { outcome: "cached" } });
      const durations = calls.filter((c) => c.name === "price.fetch_ms");
      expect(durations).toHaveLength(1); // only the request that went upstream
      expect(durations[0]!.tags).toEqual({ outcome: "ok" });
      expect(durations[0]!.value).toBeGreaterThanOrEqual(0);
    });

    it("reports error, with a duration, when Pyth fails", async () => {
      fetchMock.mockImplementation(async () => new Response("no", { status: 401 }));
      await route.GET(get());
      const calls = metricCalls();
      expect(calls).toContainEqual({ name: "price.fetch", value: 1, tags: { outcome: "error" } });
      expect(calls.find((c) => c.name === "price.fetch_ms")?.tags).toEqual({ outcome: "error" });
    });

    it("reports limited, without a duration", async () => {
      for (let i = 0; i < 21; i++) await route.GET(get("", "198.51.100.9"));
      expect(metricCalls()).toContainEqual({ name: "price.fetch", value: 1, tags: { outcome: "limited" } });
      expect(metricCalls().filter((c) => c.name === "price.fetch_ms")).toHaveLength(1); // the one real fetch
    });

    it("keeps tags to the outcome: no IP, no wallet, no key", async () => {
      await route.GET(get("", "198.51.100.77"));
      for (const call of metricCalls()) expect(Object.keys(call.tags ?? {})).toEqual(["outcome"]);
      expect(JSON.stringify(metricCalls())).not.toContain("198.51.100.77");
    });

    it("never breaks the route when metric() throws", async () => {
      metricMock.mockImplementation(() => {
        throw new RangeError("pipe is full");
      });
      const response = await route.GET(get());
      expect(response.status).toBe(200);
      metricMock.mockReset();
    });
  });

  it("is a dynamic Node.js route", () => {
    expect(route.runtime).toBe("nodejs");
    expect(route.dynamic).toBe("force-dynamic");
  });
});

describe("getPrice", () => {
  it("serves from the cache until resetPriceCache() or the TTL", async () => {
    const first = await library.getPrice({});
    expect(first.fetched).toBe(true);
    const second = await library.getPrice({});
    expect(second.fetched).toBe(false);
    expect(second.update).toBe(first.update);
    library.resetPriceCache();
    expect((await library.getPrice({})).fetched).toBe(true);
  });
});
