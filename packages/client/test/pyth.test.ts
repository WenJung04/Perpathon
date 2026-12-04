import { afterEach, describe, expect, it, vi } from "vitest";
import { ageSecs, marksE6, messageBytes } from "../src/index.ts";
import { fetchProUpdate, parseProResponse } from "../src/server/pyth.ts";
import { fixtureBody, fixtureText } from "./helpers.ts";

const API_KEY = "test-pro-key-0123456789";

describe("parseProResponse", () => {
  it("gives positive SOL, BTC and ETH prices and the payload's own timestamp", () => {
    const update = parseProResponse(fixtureBody());
    expect(update.prices.SOL).toBeGreaterThan(0);
    expect(update.prices.BTC).toBeGreaterThan(0);
    expect(update.prices.ETH).toBeGreaterThan(0);
    // the signed payload carries its timestamp (u64 LE) right after the 4-byte payload magic at byte 102
    expect(messageBytes(update).readBigUInt64LE(106)).toBe(BigInt(update.timestampUs));
    expect(update.timestampUs).toBe("1796364519600000");
  });

  it("keeps the exact mantissas and exponents, so marks are not floats", () => {
    const update = parseProResponse(fixtureBody());
    expect(update.feeds.SOL).toEqual({ price: "6701142690", exponent: -8 });
    expect(marksE6(update)).toEqual({ SOL: 67_011_426n, BTC: 51_754_475_986n, ETH: 1_554_997_980n });
    expect(update.prices.SOL).toBeCloseTo(67.0114269, 8);
  });

  it("is JSON-serialisable (no bigint, no Buffer)", () => {
    const update = parseProResponse(fixtureBody());
    expect(JSON.parse(JSON.stringify(update))).toEqual(update);
    expect(update.messageHex).toMatch(/^[0-9a-f]+$/);
  });

  it("measures an update's age against a clock", () => {
    const update = parseProResponse(fixtureBody());
    expect(ageSecs(update, 1_796_364_519_600 + 2_500)).toBeCloseTo(2.5, 6);
  });

  it("refuses a body that is not what the program would accept", () => {
    const body = fixtureBody() as { solana: { data: string }; parsed: { timestampUs: string; priceFeeds: { priceFeedId: number; price?: string }[] } };
    expect(() => parseProResponse({})).toThrow(/without a hex `solana` message/);
    expect(() => parseProResponse({ ...body, solana: { data: "abcd" } })).toThrow(/too short/);
    expect(() => parseProResponse({ ...body, solana: { data: body.solana.data.slice(0, -2) } })).toThrow(/payload size/);
    expect(() => parseProResponse({ ...body, parsed: { ...body.parsed, timestampUs: "1" } })).toThrow(/signed timestamp differs/);
    expect(() => parseProResponse({ ...body, parsed: { ...body.parsed, priceFeeds: body.parsed.priceFeeds.slice(1) } })).toThrow(/without a SOL price/);
    const zero = body.parsed.priceFeeds.map((f) => (f.priceFeedId === 2 ? { ...f, price: "0" } : f));
    expect(() => parseProResponse({ ...body, parsed: { ...body.parsed, priceFeeds: zero } })).toThrow(/ETH price is not positive/);
  });
});

describe("fetchProUpdate", () => {
  afterEach(() => vi.restoreAllMocks());

  /** A `fetch` that answers with the next entry of `script` (an Error is thrown, a number is an HTTP status). */
  function stub(script: (Error | number)[], answer: (status: number) => string = () => "{}") {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      const next = script[Math.min(calls.length, script.length - 1)]!;
      calls.push({ url, init });
      if (next instanceof Error) throw next;
      return new Response(next === 200 ? fixtureText() : answer(next), { status: next });
    }) as unknown as typeof globalThis.fetch;
    return { fetch, calls };
  }

  it("asks for SOL, BTC and ETH with the key as a bearer token", async () => {
    const { fetch, calls } = stub([200]);
    const update = await fetchProUpdate({ apiKey: API_KEY, fetch });
    expect(update.messageHex).toBe(parseProResponse(fixtureBody()).messageHex);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://pyth-lazer.dourolabs.app/v1/latest_price");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${API_KEY}`);
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ priceFeedIds: [6, 1, 2], formats: ["solana"], parsed: true });
  });

  it("uses the REST url it is given", async () => {
    const { fetch, calls } = stub([200]);
    await fetchProUpdate({ apiKey: API_KEY, restUrl: "https://pro.example.invalid/latest", fetch });
    expect(calls[0]!.url).toBe("https://pro.example.invalid/latest");
  });

  it("retries twice on a 503, then succeeds", async () => {
    const { fetch, calls } = stub([503, 503, 200]);
    const update = await fetchProUpdate({ apiKey: API_KEY, fetch });
    expect(calls).toHaveLength(3);
    expect(update.prices.SOL).toBeGreaterThan(0);
  });

  it("retries a 429 and a network error", async () => {
    const { fetch, calls } = stub([429, new TypeError("fetch failed"), 200]);
    await fetchProUpdate({ apiKey: API_KEY, fetch });
    expect(calls).toHaveLength(3);
  });

  it("does not retry a 401, and the error does not carry the key", async () => {
    const { fetch, calls } = stub([401], () => `bad key ${API_KEY}`);
    await expect(fetchProUpdate({ apiKey: API_KEY, fetch })).rejects.toSatisfy((error: Error) => {
      expect(error.message).toMatch(/HTTP 401/);
      expect(error.message).not.toContain(API_KEY);
      expect(error.message).toContain("***");
      return true;
    });
    expect(calls).toHaveLength(1);
  });

  it("gives up after 3 tries on a 5xx or on network errors", async () => {
    const five = stub([500]);
    await expect(fetchProUpdate({ apiKey: API_KEY, fetch: five.fetch })).rejects.toThrow(/HTTP 500 after 3 tries/);
    expect(five.calls).toHaveLength(3);
    const net = stub([new TypeError("fetch failed")]);
    await expect(fetchProUpdate({ apiKey: API_KEY, fetch: net.fetch })).rejects.toThrow(/failed after 3 tries: fetch failed/);
    expect(net.calls).toHaveLength(3);
  });

  it("never lets the key out through a network error either", async () => {
    const { fetch } = stub([new TypeError(`could not reach host with ${API_KEY}`)]);
    await expect(fetchProUpdate({ apiKey: API_KEY, fetch })).rejects.toSatisfy((error: Error) => !error.message.includes(API_KEY));
  });

  it("waits for a price stamped at or after notBeforeUs, asking again at most twice more", async () => {
    const timestamp = BigInt(parseProResponse(fixtureBody()).timestampUs);
    const { fetch, calls } = stub([200]);
    // already late enough: one request
    await fetchProUpdate({ apiKey: API_KEY, fetch, notBeforeUs: timestamp });
    expect(calls).toHaveLength(1);
    // never late enough (accepts a string too, as the API route passes it): 3 requests in all, then it says so
    const late = stub([200]);
    await expect(fetchProUpdate({ apiKey: API_KEY, fetch: late.fetch, notBeforeUs: (timestamp + 1_000n).toString() })).rejects.toThrow(
      /still before/,
    );
    expect(late.calls).toHaveLength(3);
  });
});
