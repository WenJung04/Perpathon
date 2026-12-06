import "server-only";
import { PM_AMM_PROGRAM_ID, PROGRAM_ID } from "@perpathon/client";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { recordRpcRequest, type RpcOutcome } from "./metrics";
import { clientIp, createRateLimiter } from "./rate-limit";

// The browser's Solana connection talks to /api/rpc, which talks to the RPC provider. The provider's URL carries an API key,
// so it lives in `RPC_UPSTREAM_URL` on the server and nowhere else. This is not an open proxy:
//   - only a page of this site may ask (Origin / Sec-Fetch-Site), one JSON-RPC call at a time, in a body of at most 8 KB;
//   - only the few methods the app calls, with their parameters checked (accounts only of the right shape, program scans only
//     of Perpathon's own accounts, transactions only if one of their instructions is Perpathon's or pm-AMM's);
//   - the call sent upstream is rebuilt from those checked parts, with no header of the caller's;
//   - each address, and all addresses together, have a budget per 10 s;
//   - nothing the provider says is passed on except a JSON-RPC answer, and even that has the URL and key scrubbed out.

const UPSTREAM_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 8_192;
/** A transaction is at most 1,232 bytes, which is 1,644 characters of base64. */
const MAX_TX_BASE64 = 1_644;
const MAX_RESPONSE_CHARS = 4_000_000;
const MAX_ACCOUNTS = 100;
const MAX_SIGNATURES = 20;
const MAX_ID_CHARS = 64;
const PUBLIC_DEVNET_URL = "https://api.devnet.solana.com";

const WINDOW_MS = 10_000;
const perAddress = createRateLimiter({ limit: 100, windowMs: WINDOW_MS });
/** Program scans are the heavy calls (the lobby makes one every 5 s). */
const scansPerAddress = createRateLimiter({ limit: 10, windowMs: WINDOW_MS });
const everyone = createRateLimiter({ limit: 500, windowMs: WINDOW_MS, maxKeys: 1 });

// JSON-RPC error codes: -32600 invalid request, -32601 method not found, -32602 invalid params, -32603 internal error,
// -32005 the node's own "limit exceeded".
const INVALID_REQUEST = -32600;
const PARSE_ERROR = -32700;
const NO_METHOD = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL = -32603;
const LIMITED = -32005;

const HEADERS = { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" };

type RpcId = string | number;
type Problem = { status: 400 | 403; message: string };
type Spec = { check: (params: unknown[]) => Problem | null; heavy?: boolean };

const invalid = (message: string): Problem => ({ status: 400, message });
const forbidden = (message: string): Problem => ({ status: 403, message });

// ---------------------------------------------------------------------------
// Checking the parameters

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isUint = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isBool = (value: unknown): value is boolean => typeof value === "boolean";
const isCommitment = (value: unknown): boolean => value === "processed" || value === "confirmed" || value === "finalized";
const isBase64Encoding = (value: unknown): boolean => value === "base64";
const hasOwn = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

function isKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) return false;
  try {
    new PublicKey(value);
    return true;
  } catch {
    return false;
  }
}

const isSignature = (value: unknown): boolean => typeof value === "string" && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value);

function isDataSlice(value: unknown): boolean {
  return isObject(value) && Object.keys(value).every((k) => k === "offset" || k === "length") && isUint(value.offset) && isUint(value.length);
}

function isMemcmp(value: unknown): boolean {
  if (!isObject(value) || !Object.keys(value).every((k) => k === "offset" || k === "bytes" || k === "encoding")) return false;
  const { offset, bytes, encoding } = value;
  return isUint(offset) && typeof bytes === "string" && bytes.length >= 1 && bytes.length <= 128 && (encoding === undefined || encoding === "base58" || encoding === "base64");
}

/** One to four filters, each a data size or a memcmp: a program scan with no filter would read every account of the program. */
function isFilters(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) return false;
  return value.every((filter) => {
    if (!isObject(filter)) return false;
    const keys = Object.keys(filter);
    if (keys.length !== 1) return false;
    if (keys[0] === "dataSize") return isUint(filter.dataSize) && filter.dataSize <= 10_240;
    return keys[0] === "memcmp" && isMemcmp(filter.memcmp);
  });
}

type Rule = (value: unknown) => boolean;

/** The options object of a call: absent, or an object whose every key is in `rules` with a value its rule accepts. */
function checkOptions(value: unknown, rules: Record<string, Rule>, required: string[] = []): Problem | null {
  if (value === undefined) return required.length > 0 ? invalid("a required option is missing") : null;
  if (!isObject(value)) return invalid("the options must be an object");
  for (const [key, entry] of Object.entries(value)) {
    const rule = hasOwn(rules, key) ? rules[key] : undefined;
    if (!rule) return invalid("an option is not accepted");
    if (!rule(entry)) return invalid("an option has a value that is not accepted");
  }
  return required.every((key) => hasOwn(value, key)) ? null : invalid("a required option is missing");
}

const READ = { commitment: isCommitment, minContextSlot: isUint };

/** `[key, options?]` */
const keyAndOptions =
  (rules: Record<string, Rule>) =>
  (params: unknown[]): Problem | null => {
    if (params.length < 1 || params.length > 2) return invalid("expected a public key and optional options");
    return isKey(params[0]) ? checkOptions(params[1], rules) : invalid("not a valid public key");
  };

/** `[options?]` */
const onlyOptions =
  (rules: Record<string, Rule>) =>
  (params: unknown[]): Problem | null =>
    params.length > 1 ? invalid("expected optional options only") : checkOptions(params[0], rules);

function checkMultipleAccounts(params: unknown[]): Problem | null {
  if (params.length < 1 || params.length > 2) return invalid("expected a list of public keys and optional options");
  const keys = params[0];
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > MAX_ACCOUNTS || !keys.every(isKey)) {
    return invalid(`expected 1 to ${MAX_ACCOUNTS} valid public keys`);
  }
  return checkOptions(params[1], { ...READ, encoding: isBase64Encoding, dataSlice: isDataSlice });
}

function checkSignatureStatuses(params: unknown[]): Problem | null {
  if (params.length < 1 || params.length > 2) return invalid("expected a list of signatures and optional options");
  const signatures = params[0];
  if (!Array.isArray(signatures) || signatures.length < 1 || signatures.length > MAX_SIGNATURES || !signatures.every(isSignature)) {
    return invalid(`expected 1 to ${MAX_SIGNATURES} signatures`);
  }
  return checkOptions(params[1], { searchTransactionHistory: isBool });
}

/** Only Perpathon's own accounts, found by a filter (the lobby's league scan). */
function checkProgramAccounts(params: unknown[]): Problem | null {
  if (params.length !== 2) return invalid("expected a program and options");
  if (params[0] !== PROGRAM_ID.toBase58()) return invalid("only Perpathon's accounts can be scanned");
  return checkOptions(params[1], { ...READ, encoding: isBase64Encoding, dataSlice: isDataSlice, withContext: isBool, filters: isFilters }, ["filters"]);
}

/** A transaction is relayed only if it is one the app would send: at least one of its instructions is for Perpathon or pm-AMM. */
function checkSendTransaction(params: unknown[]): Problem | null {
  if (params.length !== 2) return invalid("expected a transaction and options");
  const [encoded, options] = params;
  const problem = checkOptions(options, { ...READ, encoding: isBase64Encoding, skipPreflight: isBool, preflightCommitment: isCommitment, maxRetries: isUint }, ["encoding"]);
  if (problem) return problem;
  if (typeof encoded !== "string" || encoded.length > MAX_TX_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    return invalid("not a base64 transaction of at most 1,232 bytes");
  }
  let programs: PublicKey[];
  try {
    const { message } = VersionedTransaction.deserialize(Buffer.from(encoded, "base64"));
    programs = message.compiledInstructions.map((ix) => message.staticAccountKeys[ix.programIdIndex]).filter((key): key is PublicKey => !!key);
  } catch {
    return invalid("not a transaction");
  }
  return programs.some((key) => key.equals(PROGRAM_ID) || key.equals(PM_AMM_PROGRAM_ID)) ? null : forbidden("only transactions for Perpathon are relayed");
}

/** Every method the app calls on its connection, and no other. */
const SPECS = new Map<string, Spec>([
  ["getAccountInfo", { check: keyAndOptions({ ...READ, encoding: isBase64Encoding, dataSlice: isDataSlice }) }],
  ["getMultipleAccounts", { check: checkMultipleAccounts }],
  ["getBalance", { check: keyAndOptions(READ) }],
  ["getLatestBlockhash", { check: onlyOptions(READ) }],
  ["getBlockHeight", { check: onlyOptions(READ) }],
  ["getSignatureStatuses", { check: checkSignatureStatuses }],
  ["getProgramAccounts", { check: checkProgramAccounts, heavy: true }],
  ["sendTransaction", { check: checkSendTransaction }],
]);

// ---------------------------------------------------------------------------
// The provider

let resolved: { url: string; secrets: string[] } | null = null;

/** The pieces of a URL that must never be shown: the whole URL, the host, the values of its query, long path segments. */
function secretsOf(raw: string): string[] {
  const url = new URL(raw);
  const pieces = [raw, url.href, url.host, ...[...url.searchParams.values()].filter((v) => v.length >= 8), ...url.pathname.split("/").filter((s) => s.length >= 16)];
  return [...new Set(pieces)].sort((a, b) => b.length - a.length);
}

/** `RPC_UPSTREAM_URL`, or the public devnet node (with a warning that names no value) when it is unset or not an http(s) URL. */
function upstream(): { url: string; secrets: string[] } {
  if (resolved) return resolved;
  const raw = process.env.RPC_UPSTREAM_URL?.trim();
  let usable = false;
  if (raw) {
    try {
      const { protocol } = new URL(raw);
      usable = protocol === "https:" || protocol === "http:";
    } catch {
      usable = false;
    }
  }
  if (!raw || !usable) {
    console.warn(`[api/rpc] RPC_UPSTREAM_URL is ${raw ? "not an http(s) URL" : "not set"}: using the public devnet node, which limits requests hard`);
  }
  const url = raw && usable ? raw : PUBLIC_DEVNET_URL;
  resolved = { url, secrets: secretsOf(url) };
  return resolved;
}

const scrub = (text: string, secrets: string[]): string => secrets.reduce((out, secret) => out.split(secret).join("[hidden]"), text);

// ---------------------------------------------------------------------------
// One request

function reply(status: number, id: RpcId | null, code: number, message: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), { status, headers: { ...HEADERS, ...extra } });
}

/** Only a page of this site may call: its Origin names this host, or (no Origin) the browser says the call is same-origin. */
function fromOurPage(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const origin = request.headers.get("origin")?.trim();
  if (!origin) return site === "same-origin";
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const ours = [request.headers.get("x-forwarded-host")?.split(",")[0], request.headers.get("host"), new URL(request.url).host];
  return ours.some((candidate) => candidate?.trim().toLowerCase() === host);
}

/** The body as text, or null if it is over the limit (the stream is dropped as soon as it passes it). */
async function readBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function envelope(body: unknown): { id: RpcId; method: string; params: unknown[] } | null {
  if (!isObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") return null;
  const { id, method } = body;
  const params = body.params === undefined ? [] : body.params;
  if (!Array.isArray(params)) return null;
  if (!(isUint(id) || (typeof id === "string" && id.length <= MAX_ID_CHARS))) return null;
  return { id, method, params };
}

async function forward(call: { id: RpcId; method: string; params: unknown[] }): Promise<{ response: Response; outcome: RpcOutcome }> {
  const node = upstream();
  let answer: Response;
  try {
    answer = await fetch(node.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: call.id, method: call.method, params: call.params }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    // The error's text can hold the URL: say only what kind of failure it was.
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    console.error(`[api/rpc] the node ${timedOut ? "took too long" : "could not be reached"}`);
    return timedOut
      ? { response: reply(504, call.id, INTERNAL, "The node took too long, try again"), outcome: "timeout" }
      : { response: reply(502, call.id, INTERNAL, "The node is unavailable, try again"), outcome: "upstream_error" };
  }

  if (answer.status === 429) {
    const wait = answer.headers.get("retry-after");
    console.error("[api/rpc] the node answered 429");
    return {
      response: reply(429, call.id, LIMITED, "The node is busy, try again", wait && /^\d{1,4}$/.test(wait) ? { "retry-after": wait } : {}),
      outcome: "upstream_error",
    };
  }
  const text = answer.ok ? await answer.text().catch(() => null) : null;
  let parsed: unknown = null;
  try {
    parsed = text !== null && text.length <= MAX_RESPONSE_CHARS ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (text === null || !isObject(parsed) || parsed.jsonrpc !== "2.0" || !("result" in parsed || "error" in parsed)) {
    console.error(`[api/rpc] the node answered HTTP ${answer.status} without a usable body`);
    return { response: reply(502, call.id, INTERNAL, "The node is unavailable, try again"), outcome: "upstream_error" };
  }
  return { response: new Response(scrub(text, node.secrets), { status: 200, headers: HEADERS }), outcome: "ok" };
}

export async function relayRpc(request: Request): Promise<Response> {
  let method = "other";
  const done = (outcome: RpcOutcome, response: Response): Response => {
    recordRpcRequest(outcome, method);
    return response;
  };

  const ip = clientIp(request);
  const mine = perAddress.check(ip);
  if (!mine.allowed) return done("limited", reply(429, null, LIMITED, "Too many requests, slow down", { "retry-after": String(mine.retryAfterSecs) }));
  const all = everyone.check("all");
  if (!all.allowed) return done("limited", reply(429, null, LIMITED, "Too many requests, slow down", { "retry-after": String(all.retryAfterSecs) }));

  if (!fromOurPage(request)) return done("rejected", reply(403, null, INVALID_REQUEST, "This node only answers the Perpathon site"));

  const text = await readBody(request);
  if (text === null) return done("rejected", reply(413, null, INVALID_REQUEST, "The request is too large"));
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return done("rejected", reply(400, null, PARSE_ERROR, "The request is not JSON"));
  }
  const call = envelope(body);
  if (!call) return done("rejected", reply(400, null, INVALID_REQUEST, "Send one JSON-RPC 2.0 call at a time"));

  const spec = SPECS.get(call.method);
  if (!spec) return done("rejected", reply(403, call.id, NO_METHOD, "This method is not available here"));
  method = call.method;
  const problem = spec.check(call.params);
  if (problem) return done("rejected", reply(problem.status, call.id, INVALID_PARAMS, problem.message));
  if (spec.heavy) {
    const scan = scansPerAddress.check(ip);
    if (!scan.allowed) return done("limited", reply(429, call.id, LIMITED, "Too many requests, slow down", { "retry-after": String(scan.retryAfterSecs) }));
  }

  const { response, outcome } = await forward(call);
  return done(outcome, response);
}
