"use client";

import { useCallback } from "react";
import { useSolBalance } from "./useSolBalance";
import { useUsdcBalance } from "./useUsdcBalance";

/** What the connected wallet holds: the two balances the lobby's buttons depend on, polled once for the whole page. */
export type Funds = {
  /** mUSDC in base units; `null` with no wallet or before the first read. */
  usdc: bigint | null;
  /** The mUSDC read failed (and there is no earlier value): do not wait for it, let the chain decide. */
  usdcFailed: boolean;
  /** SOL in lamports; `null` with no wallet or before the first read. */
  lamports: number | null;
  /** Reads both balances again. */
  refresh: () => Promise<void>;
};

/** Below this the wallet cannot pay for a race's transactions (each fee is 5,000 lamports): 0.001 SOL. */
export const LOW_SOL_LAMPORTS = 1_000_000;

export function useFunds(): Funds {
  const usdc = useUsdcBalance();
  const sol = useSolBalance();
  const refreshUsdc = usdc.refresh;
  const refreshSol = sol.refresh;
  const refresh = useCallback(async () => {
    await Promise.all([refreshUsdc(), refreshSol()]);
  }, [refreshUsdc, refreshSol]);
  return { usdc: usdc.balance, usdcFailed: usdc.error !== null, lamports: sol.lamports, refresh };
}
