import "server-only";
import { metric } from "@vercel/functions";

// Custom metrics for the API routes (Vercel Observability; a no-op outside Vercel). Tags stay bounded: the
// outcome only. Never an IP, a wallet or anything else that grows with the number of users.

export type PriceOutcome = "ok" | "cached" | "error" | "limited";
export type FaucetOutcome = "ok" | "invalid" | "refused" | "timeout" | "error" | "limited";
export type RpcOutcome = "ok" | "rejected" | "limited" | "upstream_error" | "timeout";

/** `metric()` is synchronous and cheap, but telemetry must never be the reason a request fails. */
function emit(name: string, value: number, tags: Record<string, string>): void {
  try {
    metric(name, value, tags);
  } catch {
    // dropped on purpose
  }
}

/**
 * One `price.fetch` count per `/api/price` request that was valid enough to reach the price path.
 * `fetchMs` is given only when this request itself called Pyth (outcome ok or error), so that cache hits do
 * not drown the latency of the real calls.
 */
export function recordPriceFetch(outcome: PriceOutcome, fetchMs?: number): void {
  emit("price.fetch", 1, { outcome });
  if (fetchMs !== undefined) emit("price.fetch_ms", fetchMs, { outcome });
}

export function recordFaucetRequest(outcome: FaucetOutcome): void {
  emit("faucet.request", 1, { outcome });
}

/** One `rpc.request` per call to the relay. `method` is one of the few the relay serves, or "other" (still bounded). */
export function recordRpcRequest(outcome: RpcOutcome, method: string): void {
  emit("rpc.request", 1, { outcome, method });
}
