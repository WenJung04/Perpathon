import { PublicKey } from "@solana/web3.js";
import { recordFaucetRequest, type FaucetOutcome } from "@/lib/server/metrics";
import { clientIp, createRateLimiter } from "@/lib/server/rate-limit";

// POST /api/faucet { wallet }  ->  { ok, amount?, error? }: asks the PREDICT devnet faucet for mUSDC.
//   200  { ok: true, amount? }
//   400  { ok: false, error }   not a wallet address, or the faucet turned the request down
//   429  { ok: false, error }   this site's limit for one address (6 a minute), or the faucet's own (about one request per wallet per hour)
//   502  { ok: false, error }   the faucet is down or answered nonsense
//   504  { ok: false, error }   the faucet did not answer within 10 s

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";
const FAUCET_TIMEOUT_MS = 10_000;
const MAX_BODY_CHARS = 1_024;
const MAX_ERROR_CHARS = 200;

const INVALID = "That is not a valid wallet address";

/** Without it any script could send this server's address to the faucet with a new wallet each time. Per server instance: it blunts abuse, it is not a security boundary. */
const perAddress = createRateLimiter({ limit: 6, windowMs: 60_000 });

function reply(outcome: FaucetOutcome, status: number, body: { ok: boolean; amount?: number; error?: string }, extra: Record<string, string> = {}): Response {
  recordFaucetRequest(outcome);
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...extra } });
}

/** A base58 public key that is a point on the curve: something that can hold a wallet's keys. Null otherwise. */
function parseWallet(value: unknown): PublicKey | null {
  if (typeof value !== "string") return null;
  try {
    const key = new PublicKey(value.trim());
    return PublicKey.isOnCurve(key.toBytes()) ? key : null;
  } catch {
    return null;
  }
}

async function readWallet(request: Request): Promise<PublicKey | null> {
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_CHARS) return null;
    const body: unknown = JSON.parse(text);
    return body && typeof body === "object" ? parseWallet((body as { wallet?: unknown }).wallet) : null;
  } catch {
    return null;
  }
}

export async function POST(request: Request): Promise<Response> {
  const wallet = await readWallet(request);
  if (!wallet) return reply("invalid", 400, { ok: false, error: INVALID });
  const turn = perAddress.check(clientIp(request));
  if (!turn.allowed) {
    return reply("limited", 429, { ok: false, error: "Too many requests, try again in a minute" }, { "retry-after": String(turn.retryAfterSecs) });
  }

  let upstream: Response;
  try {
    upstream = await fetch(FAUCET_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: wallet.toBase58() }),
      signal: AbortSignal.timeout(FAUCET_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return reply("timeout", 504, { ok: false, error: "The faucet took too long, try again" });
    }
    console.error("[api/faucet] the faucet could not be reached");
    return reply("error", 502, { ok: false, error: "The faucet is unavailable, try again later" });
  }

  let body: { ok?: unknown; amount?: unknown; error?: unknown } | null = null;
  try {
    const parsed: unknown = JSON.parse(await upstream.text());
    body = parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    body = null; // not JSON
  }

  // Only a JSON answer from a non-failing faucet counts; anything else is the faucet's fault, not a refusal.
  if (!body || upstream.status >= 500) {
    console.error(`[api/faucet] the faucet answered HTTP ${upstream.status} without a usable body`);
    return reply("error", 502, { ok: false, error: "The faucet is unavailable, try again later" });
  }
  if (upstream.ok && body.ok === true) {
    return reply("ok", 200, { ok: true, ...(typeof body.amount === "number" && Number.isFinite(body.amount) ? { amount: body.amount } : {}) });
  }
  // A refusal: pass on the faucet's own words (it says when to come back), capped.
  const message = typeof body.error === "string" && body.error.trim() ? body.error.trim().slice(0, MAX_ERROR_CHARS) : "The faucet said no";
  return reply("refused", upstream.status === 429 ? 429 : 400, { ok: false, error: message });
}
