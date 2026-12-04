"use client";

import { usdcBalance } from "@perpathon/client";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { usePoll } from "./usePoll";

export const BALANCE_POLL_MS = 5_000;

/** The connected wallet's mUSDC in base units (6 decimals), polled every 5 s; `balance` is `null` with no wallet or before the first read. Call `refresh()` after a transaction. */
export function useUsdcBalance(): { balance: bigint | null; loading: boolean; error: Error | null; refresh: () => Promise<void> } {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const { data, loading, error, refresh } = usePoll(
    publicKey ? `usdc:${publicKey.toBase58()}` : null,
    () => usdcBalance(connection, publicKey!),
    BALANCE_POLL_MS,
  );
  return { balance: data, loading, error, refresh };
}
