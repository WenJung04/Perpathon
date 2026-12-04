import type { TxStatus } from "@/lib/tx";

/** The button label while a transaction is on its way ("preparing" is before `sendTx`/`sendPriced` report anything). */
export const BUSY_LABEL: Record<TxStatus | "preparing", string> = {
  preparing: "Preparing",
  pricing: "Preparing",
  signing: "Approve in your wallet",
  sending: "Sending",
  confirming: "Confirming",
};

export type Busy = TxStatus | "preparing";
