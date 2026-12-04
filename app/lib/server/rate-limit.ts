import "server-only";

// A small in-memory limiter: at most `limit` allowed requests per `windowMs` for each key (an IP). It is
// per server instance, which is enough to blunt a runaway page or script; it is not a security boundary.

export type RateLimiter = {
  /** Counts the request when it is allowed. A refused request does not count, so waiting always works. */
  check(key: string): { allowed: true } | { allowed: false; retryAfterSecs: number };
  reset(): void;
};

export function createRateLimiter(options: { limit: number; windowMs: number; maxKeys?: number }): RateLimiter {
  const { limit, windowMs, maxKeys = 5_000 } = options;
  const hits = new Map<string, number[]>(); // the times of each key's allowed requests, oldest first

  function prune(now: number): void {
    for (const [key, times] of hits) {
      if (now - times[times.length - 1]! >= windowMs) hits.delete(key);
    }
    // Still too many live keys (a flood from many addresses): drop the oldest, so memory stays bounded.
    for (const key of hits.keys()) {
      if (hits.size <= maxKeys) break;
      hits.delete(key);
    }
  }

  return {
    check(key) {
      const now = Date.now();
      const times = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      if (times.length >= limit) {
        hits.set(key, times);
        return { allowed: false, retryAfterSecs: Math.max(1, Math.ceil((times[0]! + windowMs - now) / 1000)) };
      }
      times.push(now);
      hits.delete(key); // re-insert so the Map's order is by most recent use
      hits.set(key, times);
      if (hits.size > maxKeys) prune(now);
      return { allowed: true };
    },
    reset: () => hits.clear(),
  };
}

/**
 * The caller's address. On Vercel `x-real-ip` and the first `x-forwarded-for` entry are set by the
 * platform. Anywhere else (local dev) it may be missing, and every caller then shares one bucket.
 */
export function clientIp(request: Request): string {
  const real = request.headers.get("x-real-ip")?.trim();
  if (real) return real;
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || "unknown";
}
