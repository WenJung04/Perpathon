"use client";

import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { usePoll } from "./usePoll";

export const SOL_POLL_MS = 5_000;

/** The connected wallet's SOL in lamports, polled every 5 s; `lamports` is `null` with no wallet or before the first read. Call `refresh()` after a transaction. */
export function useSolBalance(): { lamports: number | null; loading: boolean; error: Error | null; refresh: () => Promise<void> } {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const { data, loading, error, refresh } = usePoll(
    publicKey ? `sol:${publicKey.toBase58()}` : null,
    () => connection.getBalance(publicKey!, "confirmed"),
    SOL_POLL_MS,
  );
  return { lamports: data, loading, error, refresh };
}
