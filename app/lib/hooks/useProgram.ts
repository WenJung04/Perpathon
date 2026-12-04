"use client";

import { getProgram, type PerpathonProgram } from "@perpathon/client";
import { useAnchorWallet, useConnection } from "@solana/wallet-adapter-react";
import { useMemo } from "react";

/**
 * The Perpathon program on the app's connection. Bound to the connected wallet, so it can build and send
 * transactions; with no wallet connected it is read-only (account reads work, nothing can be signed).
 * The same instance is returned until the connection or the wallet changes.
 */
export function useProgram(): PerpathonProgram {
  const { connection } = useConnection();
  const wallet = useAnchorWallet();
  return useMemo(() => getProgram(connection, wallet), [connection, wallet]);
}
