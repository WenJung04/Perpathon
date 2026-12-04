import "server-only";
import { fetchProUpdate, type ProUpdate } from "@perpathon/client/server";

// The price path of `/api/price`: one signed Pyth Pro update, cached for a moment and shared by every
// request on this server instance. This is the only module (with the route) that reads the Pro key; it
// reads it when a price is asked for, never at load, and no message that leaves it contains it.

/** How long an update is served from memory. Programs accept a trade price up to 10 s old, a crank's up to 5 s. */
export const PRICE_TTL_MS = 400;

/** The most a `notBeforeUs` may be ahead of this server's clock; waiting for a later price would hold the function open. */
export const MAX_WAIT_AHEAD_MS = 15_000;

/** Pyth could not give a price. `message` is safe to log: the key is masked out of it. */
export class PriceUnavailableError extends Error {
  override name = "PriceUnavailableError";
  /** How long the failed call to Pyth took, set only on the request that made it. */
  readonly fetchMs?: number;
  constructor(message: string, fetchMs?: number) {
    super(message);
    this.fetchMs = fetchMs;
  }
}

export type PriceResult = {
  update: ProUpdate;
  /** True when this call is the one that asked Pyth; false for a cache hit or a request that shared another's call. */
  fetched: boolean;
  /** How long Pyth took, when `fetched`. */
  fetchMs?: number;
};

type Inflight = { promise: Promise<ProUpdate>; notBeforeUs: bigint };

let cached: { update: ProUpdate; at: number } | undefined;
let inflight: Inflight | undefined;

/** Forgets the cache and any call in progress (tests). */
export function resetPriceCache(): void {
  cached = undefined;
  inflight = undefined;
}

function maskKey(text: string, key: string): string {
  return key ? text.split(key).join("***") : text;
}

/**
 * The latest signed update.
 * - Within PRICE_TTL_MS of the last fetch, the cached update is served, unless `notBeforeUs` is after its timestamp.
 * - A request that arrives while Pyth is being asked shares that call, if the call is for a price at least as late.
 * - Otherwise Pyth is asked, and the answer is cached. A failure is never cached.
 */
export async function getPrice(options: { notBeforeUs?: bigint } = {}): Promise<PriceResult> {
  const required = options.notBeforeUs ?? 0n;

  if (cached && Date.now() - cached.at < PRICE_TTL_MS && BigInt(cached.update.timestampUs) >= required) {
    return { update: cached.update, fetched: false };
  }
  if (inflight && inflight.notBeforeUs >= required) {
    const shared = inflight.promise;
    try {
      return { update: await shared, fetched: false };
    } catch (error) {
      throw new PriceUnavailableError((error as Error).message); // not this request's call: no duration
    }
  }

  const apiKey = process.env.PYTH_API_KEY ?? "";
  const restUrl = process.env.PYTH_PRO_REST_URL || undefined;
  if (!apiKey) throw new PriceUnavailableError("PYTH_API_KEY is not set");

  const started = Date.now();
  const promise = fetchProUpdate({ apiKey, restUrl, notBeforeUs: options.notBeforeUs }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    throw new PriceUnavailableError(maskKey(message, apiKey));
  });
  const call: Inflight = { promise, notBeforeUs: required };
  inflight = call;
  try {
    const update = await promise;
    if (!cached || BigInt(update.timestampUs) >= BigInt(cached.update.timestampUs)) {
      cached = { update, at: Date.now() };
    }
    return { update, fetched: true, fetchMs: Date.now() - started };
  } catch (error) {
    throw new PriceUnavailableError((error as Error).message, Date.now() - started);
  } finally {
    if (inflight === call) inflight = undefined;
  }
}
