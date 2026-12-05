"use client";

import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { TransactionInstruction } from "@solana/web3.js";
import { useState } from "react";
import { sendTx, toUserFacing } from "@/lib/tx";
import type { Busy } from "./busy";

/**
 * One transaction at a time for a card with several buttons: `run(id, ixs)` sends them (unpriced, the wallet signs) and
 * tracks which button is busy and which one failed, with the error as copy fit to show. Resolves `true` when it landed.
 */
export function useSend(onLanded: () => void) {
  const wallet = useWallet();
  const { connection } = useConnection();
  const [busy, setBusy] = useState<{ id: string; status: Busy } | null>(null);
  const [error, setError] = useState<{ id: string; message: string } | null>(null);

  const run = async (id: string, ixs: TransactionInstruction[], before?: TransactionInstruction[]): Promise<boolean> => {
    setBusy({ id, status: "preparing" });
    setError(null);
    try {
      await sendTx(ixs, { wallet, connection, before, onStatus: (status) => setBusy({ id, status }) });
      onLanded();
      return true;
    } catch (e) {
      setError({ id, message: toUserFacing(e).message });
      return false;
    } finally {
      setBusy(null);
    }
  };

  return { run, busy, error, publicKey: wallet.publicKey };
}
