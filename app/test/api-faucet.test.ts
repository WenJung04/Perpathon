// @vitest-environment node
import { Keypair, PublicKey } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAKE_KEY, jsonResponse } from "./pro-fixture";

vi.mock("@vercel/functions", () => ({ metric: vi.fn() }));

const FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";
const WALLET = Keypair.generate().publicKey.toBase58();
// A program-derived address is off the curve: it has no private key, so it is not a wallet.
const OFF_CURVE = PublicKey.findProgramAddressSync([Buffer.from("not-a-wallet")], new PublicKey("2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq"))[0].toBase58();

type Route = typeof import("@/app/api/faucet/route");

let route: Route;
let metricMock: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;
let errorLog: ReturnType<typeof vi.spyOn>;

function post(body: unknown, raw = false, ip?: string): Request {
  return new Request("http://localhost/api/faucet", {
    method: "POST",
    headers: { "content-type": "application/json", ...(ip ? { "x-real-ip": ip } : {}) },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

const outcomes = () => metricMock.mock.calls.filter(([name]) => name === "faucet.request").map(([, value, tags]) => ({ value, tags }));

beforeEach(async () => {
  vi.resetModules();
  process.env.PYTH_API_KEY = FAKE_KEY;
  fetchMock = vi.fn(async () => jsonResponse({ ok: true, amount: 1000 }));
  vi.stubGlobal("fetch", fetchMock);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  metricMock = vi.mocked((await import("@vercel/functions")).metric);
  metricMock.mockClear();
  route = await import("@/app/api/faucet/route");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.PYTH_API_KEY;
});

describe("POST /api/faucet: one address cannot hammer the faucet through this site", () => {
  const wallet = () => ({ wallet: Keypair.generate().publicKey.toBase58() });

  it("answers 429 with a retry-after, without calling the faucet, once an address has asked too often", async () => {
    let status = 0;
    let sent = 0;
    for (let i = 0; i < 12 && status !== 429; i++) {
      const response = await route.POST(post(wallet(), false, "203.0.113.7"));
      status = response.status;
      if (status === 429) {
        expect(Number(response.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
        expect(await response.json()).toEqual({ ok: false, error: "Too many requests, try again in a minute" });
      } else sent += 1;
    }
    expect(status, "it never limited").toBe(429);
    expect(sent, "the limit is generous enough for a person").toBeGreaterThanOrEqual(3);
    expect(fetchMock).toHaveBeenCalledTimes(sent);
    expect(outcomes().at(-1)).toEqual({ value: 1, tags: { outcome: "limited" } });
  });

  it("limits each address on its own", async () => {
    for (let i = 0; i < 12; i++) await route.POST(post(wallet(), false, "203.0.113.7"));
    const other = await route.POST(post(wallet(), false, "198.51.100.9"));
    expect(other.status).toBe(200);
  });

  it("does not count a request that was not a wallet at all", async () => {
    for (let i = 0; i < 12; i++) expect((await route.POST(post({ wallet: "nope" }, false, "203.0.113.7"))).status).toBe(400);
    expect((await route.POST(post(wallet(), false, "203.0.113.7"))).status).toBe(200);
  });
});

describe("POST /api/faucet", () => {
  describe("rejects a bad request with 400, before the faucet is called", () => {
    it.each([
      ["a string that is not base58", { wallet: "not a wallet!" }],
      ["a base58 string of the wrong length", { wallet: "3WQ8hCqTNwjrh8WzE2" }],
      ["an empty wallet", { wallet: "" }],
      ["a missing wallet", {}],
      ["a wallet that is not a string", { wallet: 12345 }],
      ["a wallet that is an object", { wallet: { toString: "x" } }],
      ["an off-curve address (a PDA)", { wallet: OFF_CURVE }],
      ["a JSON array", ["x"]],
      ["null", null],
    ])("%s", async (_name, body) => {
      const response = await route.POST(post(body));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: "That is not a valid wallet address" });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(outcomes()).toEqual([{ value: 1, tags: { outcome: "invalid" } }]);
    });

    it("a body that is not JSON", async () => {
      const response = await route.POST(post("{not json", true));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: "That is not a valid wallet address" });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("a body that is far too large", async () => {
      const response = await route.POST(post(JSON.stringify({ wallet: "1".repeat(100_000) }), true));
      expect(response.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("posts { wallet } to the PREDICT faucet with a 10 s timeout and returns { ok, amount }", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const response = await route.POST(post({ wallet: WALLET }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, amount: 1000 });
    expect(response.headers.get("cache-control")).toBe("no-store");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(FAUCET_URL);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ wallet: WALLET });
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(outcomes()).toEqual([{ value: 1, tags: { outcome: "ok" } }]);
  });

  it("sends the canonical base58 form, trimmed", async () => {
    await route.POST(post({ wallet: `  ${WALLET}\n` }));
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string)).toEqual({ wallet: WALLET });
  });

  it("does not hand the faucet anything but the wallet: no key, no auth header", async () => {
    await route.POST(post({ wallet: WALLET }));
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.stringify(init)).not.toContain(FAKE_KEY);
    expect(Object.keys(init.headers as Record<string, string>).map((h) => h.toLowerCase())).toEqual(["content-type"]);
  });

  it("leaves out an amount the faucet did not send, and ignores fields it does not know", async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ ok: true, signature: "5abc", secret: "x" }));
    const response = await route.POST(post({ wallet: WALLET }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("passes the faucet's refusal on as 429 when it is rate limited", async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ ok: false, error: "Try again in 52 minutes" }, 429));
    const response = await route.POST(post({ wallet: WALLET }));
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ ok: false, error: "Try again in 52 minutes" });
    expect(outcomes()).toEqual([{ value: 1, tags: { outcome: "refused" } }]);
  });

  it("passes another refusal on as 400, and a plain message when the faucet gave none", async () => {
    fetchMock.mockImplementationOnce(async () => jsonResponse({ ok: false, error: "Wallet is blocked" }, 403));
    const blocked = await route.POST(post({ wallet: WALLET }));
    expect(blocked.status).toBe(400);
    expect(await blocked.json()).toEqual({ ok: false, error: "Wallet is blocked" });

    fetchMock.mockImplementationOnce(async () => jsonResponse({ ok: false }, 200));
    const silent = await route.POST(post({ wallet: WALLET }));
    expect(silent.status).toBe(400);
    expect(await silent.json()).toEqual({ ok: false, error: "The faucet said no" });
  });

  it("caps a long error message from the faucet", async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ ok: false, error: "x".repeat(5000) }, 400));
    const body = await (await route.POST(post({ wallet: WALLET }))).json();
    expect(body.error.length).toBeLessThanOrEqual(200);
  });

  it("answers 502 with a generic message, echoing nothing, when the faucet breaks", async () => {
    fetchMock.mockImplementation(async () => new Response("<html>UPSTREAM-STACK-TRACE</html>", { status: 500 }));
    const response = await route.POST(post({ wallet: WALLET }));
    const text = await response.text();
    expect(response.status).toBe(502);
    expect(JSON.parse(text)).toEqual({ ok: false, error: "The faucet is unavailable, try again later" });
    expect(text).not.toContain("UPSTREAM-STACK-TRACE");
    expect(outcomes()).toEqual([{ value: 1, tags: { outcome: "error" } }]);
  });

  it("answers 502 when the faucet's answer is not JSON, even with a 200", async () => {
    fetchMock.mockImplementation(async () => new Response("ok!", { status: 200 }));
    const response = await route.POST(post({ wallet: WALLET }));
    expect(response.status).toBe(502);
    expect((await response.json()).ok).toBe(false);
  });

  it("answers 502 on a network error", async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });
    const response = await route.POST(post({ wallet: WALLET }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ ok: false, error: "The faucet is unavailable, try again later" });
    expect(outcomes()).toEqual([{ value: 1, tags: { outcome: "error" } }]);
  });

  it("answers 504 when the 10 s timeout fires", async () => {
    fetchMock.mockImplementation(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    const response = await route.POST(post({ wallet: WALLET }));
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({ ok: false, error: "The faucet took too long, try again" });
    expect(outcomes()).toEqual([{ value: 1, tags: { outcome: "timeout" } }]);
  });

  it("tags metrics with the outcome only: no wallet, no IP", async () => {
    await route.POST(post({ wallet: WALLET }));
    await route.POST(post({ wallet: "nope" }));
    for (const [, , tags] of metricMock.mock.calls) expect(Object.keys(tags as object)).toEqual(["outcome"]);
    expect(JSON.stringify(metricMock.mock.calls)).not.toContain(WALLET);
  });

  it("never breaks the route when metric() throws", async () => {
    metricMock.mockImplementation(() => {
      throw new RangeError("pipe is full");
    });
    expect((await route.POST(post({ wallet: WALLET }))).status).toBe(200);
    metricMock.mockReset();
  });

  it("is a dynamic Node.js route", () => {
    expect(route.runtime).toBe("nodejs");
    expect(route.dynamic).toBe("force-dynamic");
  });

  it("logs no wallet and no key", async () => {
    fetchMock.mockImplementation(async () => new Response("down", { status: 500 }));
    await route.POST(post({ wallet: WALLET }));
    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).not.toContain(WALLET);
    expect(logged).not.toContain(FAKE_KEY);
  });
});
