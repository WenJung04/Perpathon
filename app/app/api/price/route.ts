import { MAX_WAIT_AHEAD_MS, PriceUnavailableError, getPrice } from "@/lib/server/pyth";
import { recordPriceFetch } from "@/lib/server/metrics";
import { clientIp, createRateLimiter } from "@/lib/server/rate-limit";

// GET /api/price[?notBeforeUs=<µs>]  ->  200 ProUpdate, the latest signed Pyth Pro message for SOL, BTC and ETH.
// The Pro key stays on the server (lib/server/pyth.ts); the browser only ever sees the signed update.
//   400  { error }   notBeforeUs is not a time in microseconds, or is too far ahead
//   429  { error }   more than 20 requests in 10 s from one IP (Retry-After says when to come back)
//   502  { error }   Pyth could not be reached or refused; the same generic message whatever the cause

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };
const UNAVAILABLE = { error: "Prices are unavailable, try again" };

const limiter = createRateLimiter({ limit: 20, windowMs: 10_000 });

function reply(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

/** The `notBeforeUs` query: undefined when absent, null when it is not a plausible time. */
function parseNotBefore(raw: string | null): bigint | undefined | null {
  if (raw === null) return undefined;
  if (!/^\d{1,20}$/.test(raw)) return null;
  const value = BigInt(raw);
  return value <= 0xffff_ffff_ffff_ffffn ? value : null;
}

export async function GET(request: Request): Promise<Response> {
  const verdict = limiter.check(clientIp(request));
  if (!verdict.allowed) {
    recordPriceFetch("limited");
    return reply(429, { error: "Too many requests, slow down" }, { "retry-after": String(verdict.retryAfterSecs) });
  }

  const notBeforeUs = parseNotBefore(new URL(request.url).searchParams.get("notBeforeUs"));
  if (notBeforeUs === null) return reply(400, { error: "notBeforeUs must be a time in microseconds" });
  if (notBeforeUs !== undefined && notBeforeUs > (BigInt(Date.now()) + BigInt(MAX_WAIT_AHEAD_MS)) * 1000n) {
    return reply(400, { error: "notBeforeUs is too far ahead" });
  }

  try {
    const { update, fetched, fetchMs } = await getPrice({ notBeforeUs });
    recordPriceFetch(fetched ? "ok" : "cached", fetched ? fetchMs : undefined);
    return reply(200, update);
  } catch (error) {
    // `message` has the key masked out. Nothing from Pyth's body reaches the response.
    console.error("[api/price] Pyth Pro failed:", error instanceof Error ? error.message : "unknown error");
    recordPriceFetch("error", error instanceof PriceUnavailableError ? error.fetchMs : undefined);
    return reply(502, UNAVAILABLE);
  }
}
