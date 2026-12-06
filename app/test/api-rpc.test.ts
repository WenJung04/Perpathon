// @vitest-environment node
import { PM_AMM_PROGRAM_ID, PROGRAM_ID } from "@perpathon/client";
import { Connection, Keypair, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@vercel/functions", () => ({ metric: vi.fn() }));

// The relay's upstream URL carries a secret key. Every test below that looks at a response also looks for it.
const KEY = "SECRETKEY0123456789abcdef";
const UPSTREAM = `https://devnet.rpc-provider.example/v1/${KEY}?api-key=${KEY}`;
const PUBLIC_DEVNET = "https://api.devnet.solana.com";
const ORIGIN = "https://perpathon.example";

type Route = typeof import("@/app/api/rpc/route");

let route: Route;
let upstream: ReturnType<typeof vi.fn>;
let metricMock: ReturnType<typeof vi.fn>;
let errorLog: ReturnType<typeof vi.spyOn>;
let warnLog: ReturnType<typeof vi.spyOn>;

const payer = Keypair.generate();
const KEY1 = Keypair.generate().publicKey.toBase58();
const SIG = "5".repeat(88);
const BLOCKHASH = Keypair.generate().publicKey.toBase58();
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const MEMCMP = { memcmp: { offset: 0, bytes: "2ZCLb6yfqYB" } };

/** What the node answers for each method, as the real one would. */
const RESULTS: Record<string, unknown> = {
  getAccountInfo: { context: { slot: 1 }, value: null },
  getMultipleAccounts: { context: { slot: 1 }, value: [null, null] },
  getBalance: { context: { slot: 1 }, value: 5 },
  getLatestBlockhash: { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 100 } },
  getBlockHeight: 99,
  getSignatureStatuses: { context: { slot: 1 }, value: [null] },
  getProgramAccounts: [],
  sendTransaction: SIG,
};

type Call = { jsonrpc: string; id: unknown; method: string; params: unknown[] };

function request(
  method: string,
  params: unknown[],
  { id = 1, headers = {}, ip = "1.2.3.4", raw }: { id?: unknown; headers?: Record<string, string>; ip?: string; raw?: string } = {},
): Request {
  return new Request(`${ORIGIN}/api/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "x-real-ip": ip, ...headers },
    body: raw ?? JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

/** A signed transaction with one instruction for `programId`. */
function txOf(...programIds: typeof PROGRAM_ID[]): Transaction {
  const tx = new Transaction({ feePayer: payer.publicKey, blockhash: BLOCKHASH, lastValidBlockHeight: 100 });
  tx.add(...programIds.map((programId) => new TransactionInstruction({ programId, keys: [], data: Buffer.from([1]) })));
  tx.sign(payer);
  return tx;
}
const b64 = (tx: Transaction) => tx.serialize().toString("base64");

const sentCalls = (): Call[] => upstream.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string) as Call);
const outcomes = () => metricMock.mock.calls.filter(([name]) => name === "rpc.request").map(([, , tags]) => tags);

/** Nothing of the secret may be in anything a caller can see. */
async function expectNoSecret(response: Response): Promise<string> {
  const text = await response.clone().text();
  const headers = JSON.stringify([...response.headers.entries()]);
  for (const seen of [text, headers, errorLog.mock.calls.flat().join(" "), warnLog.mock.calls.flat().join(" ")]) {
    expect(seen).not.toContain(KEY);
    expect(seen).not.toContain("rpc-provider.example");
  }
  return text;
}

beforeEach(async () => {
  vi.resetModules();
  process.env.RPC_UPSTREAM_URL = UPSTREAM;
  upstream = vi.fn(async (_url: string, init: RequestInit) => {
    const call = JSON.parse(init.body as string) as Call;
    return Response.json({ jsonrpc: "2.0", id: call.id, result: RESULTS[call.method] ?? null });
  });
  vi.stubGlobal("fetch", upstream);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  warnLog = vi.spyOn(console, "warn").mockImplementation(() => {});
  metricMock = vi.mocked((await import("@vercel/functions")).metric);
  metricMock.mockClear();
  route = await import("@/app/api/rpc/route");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.RPC_UPSTREAM_URL;
});

describe("POST /api/rpc relays what the app needs", () => {
  it("sends the node a call it rebuilt itself and hands back the answer, uncached", async () => {
    const response = await route.POST(request("getAccountInfo", [KEY1, { encoding: "base64", commitment: "confirmed" }], { id: "abc-7" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: "abc-7", result: RESULTS.getAccountInfo });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe(UPSTREAM);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      jsonrpc: "2.0",
      id: "abc-7",
      method: "getAccountInfo",
      params: [KEY1, { encoding: "base64", commitment: "confirmed" }],
    });
  });

  it("forwards nothing of the caller's: no cookie, no authorization, no extra field", async () => {
    const raw = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBlockHeight", params: [], extra: "x", "x-api-key": "other" });
    await route.POST(request("", [], { raw, headers: { cookie: "session=1", authorization: "Bearer t", "x-api-key": "k" } }));
    const [, init] = upstream.mock.calls[0]! as [string, RequestInit];
    expect(Object.keys(init.headers as object).map((h) => h.toLowerCase())).toEqual(["content-type"]);
    expect(JSON.parse(init.body as string)).toEqual({ jsonrpc: "2.0", id: 1, method: "getBlockHeight", params: [] });
  });

  it("answers a real web3.js Connection for every call the app makes", async () => {
    const connection = new Connection(`${ORIGIN}/api/rpc`, {
      commitment: "confirmed",
      disableRetryOnRateLimit: true,
      fetch: (input, init) => route.POST(new Request(input as string, { ...(init as RequestInit), headers: { ...(init?.headers as object), origin: ORIGIN, "x-real-ip": "9.9.9.9" } })),
    });
    const key = Keypair.generate().publicKey;
    expect(await connection.getAccountInfo(key, "confirmed")).toBeNull();
    expect(await connection.getMultipleAccountsInfo([key, key], "confirmed")).toEqual([null, null]);
    expect(await connection.getBalance(key, "confirmed")).toBe(5);
    expect((await connection.getLatestBlockhash("confirmed")).lastValidBlockHeight).toBe(100);
    expect(await connection.getBlockHeight("confirmed")).toBe(99);
    expect((await connection.getSignatureStatuses([SIG])).value).toEqual([null]);
    expect(await connection.getProgramAccounts(PROGRAM_ID, { commitment: "confirmed", filters: [MEMCMP] })).toEqual([]);
    expect(await connection.sendRawTransaction(txOf(PROGRAM_ID).serialize(), { preflightCommitment: "confirmed" })).toBe(SIG);
    expect(sentCalls().map((c) => c.method)).toEqual([
      "getAccountInfo",
      "getMultipleAccounts",
      "getBalance",
      "getLatestBlockhash",
      "getBlockHeight",
      "getSignatureStatuses",
      "getProgramAccounts",
      "sendTransaction",
    ]);
  });

  it("relays a transaction that holds a pm-AMM instruction among others (a bet carries a price check and compute budget)", async () => {
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash: BLOCKHASH, lastValidBlockHeight: 100 });
    tx.add(
      new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [], data: Buffer.from([2]) }),
      new TransactionInstruction({ programId: PM_AMM_PROGRAM_ID, keys: [], data: Buffer.from([3]) }),
    );
    tx.sign(payer);
    const response = await route.POST(request("sendTransaction", [b64(tx), { encoding: "base64", preflightCommitment: "confirmed" }]));
    expect(response.status).toBe(200);
  });

  it("passes on an error the node reports (a failed simulation), which the app reads to explain a failure", async () => {
    upstream.mockResolvedValueOnce(
      Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32002, message: "Transaction simulation failed: custom program error: 0x177a", data: { logs: ["Program log: x"] } } }),
    );
    const response = await route.POST(request("sendTransaction", [b64(txOf(PROGRAM_ID)), { encoding: "base64" }]));
    const body = await response.json();
    expect(body.error).toEqual({ code: -32002, message: "Transaction simulation failed: custom program error: 0x177a", data: { logs: ["Program log: x"] } });
  });
});

describe("POST /api/rpc only answers its own page", () => {
  it("has a POST handler and no other: Next answers 405 to the rest", () => {
    const handlers = Object.keys(route).filter((name) => /^(GET|HEAD|PUT|PATCH|DELETE|OPTIONS|POST)$/.test(name));
    expect(handlers).toEqual(["POST"]);
  });

  it.each([
    ["another site's origin", { origin: "https://evil.example" }],
    ["a look-alike host", { origin: "https://perpathon.example.evil.example" }],
    ["no origin and no fetch metadata (a script, curl)", { origin: "" }],
    ["a cross-site fetch", { "sec-fetch-site": "cross-site" }],
    ["a same-site fetch from another subdomain", { "sec-fetch-site": "same-site" }],
  ])("403 for %s", async (_name, headers) => {
    const response = await route.POST(request("getBlockHeight", [], { headers: headers as Record<string, string> }));
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe(-32600);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("lets a browser through that sends fetch metadata and no origin", async () => {
    const response = await route.POST(request("getBlockHeight", [], { headers: { origin: "", "sec-fetch-site": "same-origin" } }));
    expect(response.status).toBe(200);
  });
});

describe("POST /api/rpc refuses what it should not relay, before the node hears of it", () => {
  const bad = async (req: Request, status: number, code: number) => {
    const response = await route.POST(req);
    expect(response.status).toBe(status);
    expect((await response.json()).error.code).toBe(code);
    expect(upstream).not.toHaveBeenCalled();
  };

  it("400 for a body that is not JSON (a parse error)", async () => bad(request("", [], { raw: "{nope" }), 400, -32700));

  it.each([
    ["a JSON array (a batch)", JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "getBlockHeight", params: [] }])],
    ["null", "null"],
    ["a request with no method", JSON.stringify({ jsonrpc: "2.0", id: 1, params: [] })],
    ["a method that is not a string", JSON.stringify({ jsonrpc: "2.0", id: 1, method: 5, params: [] })],
    ["the wrong version", JSON.stringify({ jsonrpc: "1.0", id: 1, method: "getBlockHeight", params: [] })],
    ["an object as id", JSON.stringify({ jsonrpc: "2.0", id: { a: 1 }, method: "getBlockHeight", params: [] })],
    ["a very long id", JSON.stringify({ jsonrpc: "2.0", id: "x".repeat(200), method: "getBlockHeight", params: [] })],
    ["params that are not an array", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBlockHeight", params: { a: 1 } })],
  ])("400 for %s", async (_name, raw) => bad(request("", [], { raw }), 400, -32600));

  it("413 for a body over 8 KB", async () => {
    const raw = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBlockHeight", params: [], pad: "x".repeat(9_000) });
    await bad(request("", [], { raw }), 413, -32600);
  });

  it.each([
    "getBlock",
    "getTransaction",
    "getSignaturesForAddress",
    "getTokenLargestAccounts",
    "getProgramAccountsV2",
    "simulateTransaction",
    "requestAirdrop",
    "getHealth",
    "getVersion",
    "getSlot",
    "constructor",
    "__proto__",
    "toString",
  ])("403 for the method %s", async (method) => bad(request(method, []), 403, -32601));

  it.each<[string, string, unknown[]]>([
    ["getAccountInfo", "no params", []],
    ["getAccountInfo", "a key that is not base58", ["not a key!"]],
    ["getAccountInfo", "a key of the wrong length", ["3WQ8hCqTNwjrh8WzE2"],],
    ["getAccountInfo", "a key that is not a string", [12345]],
    ["getAccountInfo", "jsonParsed encoding", [KEY1, { encoding: "jsonParsed" }]],
    ["getAccountInfo", "a config key it does not know", [KEY1, { commitment: "confirmed", foo: 1 }]],
    ["getAccountInfo", "a commitment it does not know", [KEY1, { commitment: "max" }]],
    ["getAccountInfo", "a config that is not an object", [KEY1, "confirmed"]],
    ["getAccountInfo", "a third param", [KEY1, {}, 3]],
    ["getMultipleAccounts", "no keys", [[]]],
    ["getMultipleAccounts", "101 keys", [Array(101).fill(KEY1)]],
    ["getMultipleAccounts", "a key that is not valid", [[KEY1, "nope"]]],
    ["getMultipleAccounts", "one key not in a list", [KEY1]],
    ["getBalance", "no key", [{}]],
    ["getLatestBlockhash", "a config it does not know", [{ commitment: "confirmed", minContextSlot: "x" }]],
    ["getBlockHeight", "a config it does not know", [{ transactionDetails: "full" }]],
    ["getSignatureStatuses", "21 signatures", [Array(21).fill(SIG)]],
    ["getSignatureStatuses", "a signature that is not one", [["abc"]]],
    ["getSignatureStatuses", "no signatures", [[]]],
    ["getProgramAccounts", "another program", [TOKEN_PROGRAM, { filters: [{ dataSize: 165 }] }]],
    ["getProgramAccounts", "the pm-AMM program", [PM_AMM_PROGRAM_ID.toBase58(), { filters: [MEMCMP] }]],
    ["getProgramAccounts", "no config", [PROGRAM_ID.toBase58()]],
    ["getProgramAccounts", "no filter (every account of the program)", [PROGRAM_ID.toBase58(), { commitment: "confirmed" }]],
    ["getProgramAccounts", "an empty filter list", [PROGRAM_ID.toBase58(), { filters: [] }]],
    ["getProgramAccounts", "5 filters", [PROGRAM_ID.toBase58(), { filters: Array(5).fill(MEMCMP) }]],
    ["getProgramAccounts", "a filter it does not know", [PROGRAM_ID.toBase58(), { filters: [{ bogus: 1 }] }]],
    ["getProgramAccounts", "a memcmp that is too long", [PROGRAM_ID.toBase58(), { filters: [{ memcmp: { offset: 0, bytes: "1".repeat(200) } }] }]],
    ["sendTransaction", "no params", []],
    ["sendTransaction", "base58 encoding", [b64(txOf(PROGRAM_ID)), { encoding: "base58" }]],
    ["sendTransaction", "no encoding", [b64(txOf(PROGRAM_ID))]],
    ["sendTransaction", "something that is not a transaction", ["aGVsbG8=", { encoding: "base64" }]],
    ["sendTransaction", "text that is not base64", ["!!!!", { encoding: "base64" }]],
    ["sendTransaction", "a config key it does not know", [b64(txOf(PROGRAM_ID)), { encoding: "base64", foo: 1 }]],
    ["sendTransaction", "a transaction over 1,232 bytes", ["A".repeat(1_800), { encoding: "base64" }]],
  ])("400 for %s with %s", async (method, _name, params) => bad(request(method, params), 400, -32602));

  it("403 for a transaction that is for none of the app's programs", async () => {
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash: BLOCKHASH, lastValidBlockHeight: 100 });
    tx.add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
    tx.sign(payer);
    await bad(request("sendTransaction", [b64(tx), { encoding: "base64" }]), 403, -32602);
  });
});

describe("POST /api/rpc never lets the upstream secret out", () => {
  it("does not repeat the URL when the node cannot be reached, and says so plainly", async () => {
    upstream.mockRejectedValueOnce(new Error(`fetch failed: connect ECONNREFUSED ${UPSTREAM}`));
    const response = await route.POST(request("getBlockHeight", []));
    expect(response.status).toBe(502);
    const text = await expectNoSecret(response);
    expect(JSON.parse(text).error.code).toBe(-32603);
    expect(outcomes()).toEqual([{ outcome: "upstream_error", method: "getBlockHeight" }]);
  });

  it("does not repeat what a failing node says about a request", async () => {
    upstream.mockResolvedValueOnce(new Response(`Unauthorized: bad key ${KEY} at ${UPSTREAM}`, { status: 401, headers: { "set-cookie": "a=b", "x-secret-header": KEY } }));
    const response = await route.POST(request("getBlockHeight", []));
    expect(response.status).toBe(502);
    await expectNoSecret(response);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("hides the key even if the node's own answer echoes it", async () => {
    upstream.mockResolvedValueOnce(
      Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: `Rate limited for key ${KEY} on ${UPSTREAM}`, data: { url: UPSTREAM, key: KEY } } }),
    );
    const response = await route.POST(request("getBlockHeight", []));
    const body = JSON.parse(await expectNoSecret(response));
    expect(body.error.code).toBe(-32005);
  });

  it("answers with its own few headers, not the node's", async () => {
    upstream.mockResolvedValueOnce(
      Response.json({ jsonrpc: "2.0", id: 1, result: 1 }, { headers: { "set-cookie": "a=b", "x-provider-account": "acct-77", "access-control-allow-origin": "*" } }),
    );
    const response = await route.POST(request("getBlockHeight", []));
    expect([...response.headers.keys()].sort()).toEqual(["cache-control", "content-type", "x-content-type-options"]);
  });

  it("is a 429 for the caller when the node says 429, with no detail", async () => {
    upstream.mockResolvedValueOnce(new Response(`slow down ${KEY}`, { status: 429, headers: { "retry-after": "3" } }));
    const response = await route.POST(request("getBlockHeight", []));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("3");
    await expectNoSecret(response);
  });

  it("is a 504 when the node is too slow", async () => {
    upstream.mockRejectedValueOnce(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));
    const response = await route.POST(request("getBlockHeight", []));
    expect(response.status).toBe(504);
    expect(outcomes()).toEqual([{ outcome: "timeout", method: "getBlockHeight" }]);
    await expectNoSecret(response);
  });

  it.each([
    ["an answer that is not JSON", () => new Response(`<html>${KEY}</html>`, { status: 200 })],
    ["an answer that is not a JSON-RPC response", () => Response.json({ hello: KEY })],
    ["an answer over 4 MB", () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "x".repeat(4_100_000) }))],
  ])("is a 502 for %s", async (_name, make) => {
    upstream.mockResolvedValueOnce(make());
    const response = await route.POST(request("getBlockHeight", []));
    expect(response.status).toBe(502);
    await expectNoSecret(response);
  });

  it("scrubs a key that sits in the URL's path, not only its query", async () => {
    process.env.RPC_UPSTREAM_URL = `https://rpc.provider.example/${KEY}`;
    vi.resetModules();
    route = await import("@/app/api/rpc/route");
    upstream.mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, error: { code: -1, message: `bad ${KEY}` } }));
    const response = await route.POST(request("getBlockHeight", []));
    expect(await response.text()).not.toContain(KEY);
  });
});

describe("POST /api/rpc limits what one caller can ask", () => {
  it("answers 429 with retry-after after 100 calls in 10 s from one address, and not for another", async () => {
    for (let i = 0; i < 100; i++) expect((await route.POST(request("getBlockHeight", []))).status).toBe(200);
    const refused = await route.POST(request("getBlockHeight", []));
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await refused.json()).error.code).toBe(-32005);
    expect((await route.POST(request("getBlockHeight", [], { ip: "5.6.7.8" }))).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(101);
  });

  it("counts a refused call too, so a flood of garbage is cut off before it is read", async () => {
    for (let i = 0; i < 100; i++) await route.POST(request("", [], { raw: "{nope" }));
    expect((await route.POST(request("getBlockHeight", []))).status).toBe(429);
  });

  it("allows 10 program scans in 10 s from one address, a lot fewer than other calls", async () => {
    const scan = () => route.POST(request("getProgramAccounts", [PROGRAM_ID.toBase58(), { commitment: "confirmed", filters: [MEMCMP] }]));
    for (let i = 0; i < 10; i++) expect((await scan()).status).toBe(200);
    expect((await scan()).status).toBe(429);
    expect((await route.POST(request("getBlockHeight", []))).status).toBe(200);
  });

  it("answers 429 to everyone once the node has been asked 500 times in 10 s, from any number of addresses", async () => {
    for (let i = 0; i < 500; i++) expect((await route.POST(request("getBlockHeight", [], { ip: `10.0.${i >> 8}.${i & 255}` }))).status).toBe(200);
    expect((await route.POST(request("getBlockHeight", [], { ip: "10.9.9.9" }))).status).toBe(429);
  });
});

describe("POST /api/rpc is told where the node is", () => {
  it("uses the public devnet node when RPC_UPSTREAM_URL is not set, and says so once", async () => {
    delete process.env.RPC_UPSTREAM_URL;
    vi.resetModules();
    route = await import("@/app/api/rpc/route");
    await route.POST(request("getBlockHeight", []));
    await route.POST(request("getBlockHeight", []));
    expect(upstream.mock.calls.map(([url]) => url)).toEqual([PUBLIC_DEVNET, PUBLIC_DEVNET]);
    expect(warnLog).toHaveBeenCalledTimes(1);
  });

  it("does the same for a value that is not an http(s) URL, without printing it", async () => {
    process.env.RPC_UPSTREAM_URL = `ws://rpc.provider.example/${KEY}`;
    vi.resetModules();
    route = await import("@/app/api/rpc/route");
    await route.POST(request("getBlockHeight", []));
    expect(upstream.mock.calls[0]![0]).toBe(PUBLIC_DEVNET);
    expect(warnLog.mock.calls.flat().join(" ")).not.toContain(KEY);
  });
});

describe("POST /api/rpc counts its calls", () => {
  it("records the outcome and the method, and 'other' for a method it does not know", async () => {
    await route.POST(request("getBalance", [KEY1]));
    await route.POST(request("requestAirdrop", [KEY1, 1]));
    expect(outcomes()).toEqual([
      { outcome: "ok", method: "getBalance" },
      { outcome: "rejected", method: "other" },
    ]);
  });
});
