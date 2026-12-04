"use client";

import { useConnection } from "@solana/wallet-adapter-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { sharedChainOffset } from "@/lib/chainClock";
import { usePoll } from "./usePoll";

/** How often the clock sysvar is read again. */
export const CLOCK_POLL_MS = 5_000;

export type ChainClock = {
  /** The offset has been read at least once. Before that `nowMs()` is the local clock. */
  synced: boolean;
  /** The cluster's clock minus this machine's, in ms (`null` before the first read). */
  offsetMs: number | null;
  /** The cluster's time now in ms: the local clock plus the offset. This is what the program's `Clock` will say, give or take a second. */
  nowMs: () => number;
  /** The same in whole seconds, as the program sees it (`unix_timestamp`): compare it with a league's `nextCheckpointTs`-style seconds. */
  nowSecs: () => number;
};

/**
 * The cluster's clock, from the clock sysvar (re-read every 5 s, the offset kept as a rolling best estimate). Use it for
 * anything the program decides on its own clock: whether a checkpoint is due, a price's age, countdowns to a deadline.
 * Never compare an on-chain time with `Date.now()` directly: this machine, Pyth and the cluster disagree by a second or two.
 *
 * It re-renders when the offset changes. For a ticking countdown pass `tickMs` (1000) and read `nowMs()` while rendering;
 * `nowMs` and `nowSecs` keep their identity until the offset changes, so they are safe in effect dependencies.
 */
export function useChainClock(options: { tickMs?: number } = {}): ChainClock {
  const { connection } = useConnection();
  const { data: offsetMs } = usePoll(`chain-clock:${connection.rpcEndpoint}`, () => sharedChainOffset(connection), CLOCK_POLL_MS);

  const { tickMs } = options;
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!tickMs) return;
    const id = setInterval(() => setTick((n) => n + 1), tickMs);
    return () => clearInterval(id);
  }, [tickMs]);

  const nowMs = useCallback(() => Date.now() + (offsetMs ?? 0), [offsetMs]);
  const nowSecs = useCallback(() => Math.floor(nowMs() / 1000), [nowMs]);
  return useMemo(() => ({ synced: offsetMs !== null, offsetMs, nowMs, nowSecs }), [offsetMs, nowMs, nowSecs]);
}
