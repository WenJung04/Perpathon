import { HistoryUnavailableError, getCandles, isMarket, isResolution } from "@/lib/server/history";
import { clientIp, createRateLimiter } from "@/lib/server/rate-limit";

// GET /api/history?market=SOL|BTC|ETH&resolution=1|5|15  ->  200 { candles: [{ time, open, high, low, close }] }, oldest first
// (time in seconds, price in USD). Pyth Pro's history for the chart; the Pro key stays on the server (lib/server/history.ts).
//   400  { error }   market or resolution is not one of the above
//   429  { error }   more than 30 requests in 10 s from one IP
//   502  { error }   Pyth could not be reached or refused; the same generic message whatever the cause

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const limiter = createRateLimiter({ limit: 30, windowMs: 10_000 });

function reply(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}

export async function GET(request: Request): Promise<Response> {
  const verdict = limiter.check(clientIp(request));
  if (!verdict.allowed) return reply(429, { error: "Too many requests, slow down" }, { "retry-after": String(verdict.retryAfterSecs) });

  const params = new URL(request.url).searchParams;
  const market = params.get("market");
  const resolution = params.get("resolution") ?? "1";
  if (!isMarket(market)) return reply(400, { error: "market must be SOL, BTC or ETH" });
  if (!isResolution(resolution)) return reply(400, { error: "resolution must be 1, 5 or 15" });

  try {
    return reply(200, { candles: await getCandles(market, resolution) });
  } catch (error) {
    console.error("[api/history] Pyth history failed:", error instanceof HistoryUnavailableError ? error.message : "unknown error");
    return reply(502, { error: "The chart is unavailable, try again" });
  }
}
