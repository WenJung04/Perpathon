"use client";

import type { Adapter } from "@solana/wallet-adapter-base";
import { PhantomWalletAdapter } from "@solana/wallet-adapter-phantom";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import { SolflareWalletAdapter } from "@solana/wallet-adapter-solflare";
import type { ConnectionConfig } from "@solana/web3.js";
import type { ReactNode } from "react";
import { rpcEndpoint } from "@/lib/env";

// Wallets that implement the Wallet Standard (Phantom, Solflare, Backpack...) announce themselves and are
// listed by autodetect; when one of them is installed that entry wins over the adapter below of the same name.
// The two explicit adapters exist for visitors with no wallet: the modal lists them as "not installed" with a
// link to get the extension, instead of a dead end. Each value keeps one identity across renders.
const WALLET_ADAPTERS: Adapter[] = [new PhantomWalletAdapter(), new SolflareWalletAdapter()];
// A new config object each render would make a new Connection (and Program) each time.
const CONNECTION_CONFIG: ConnectionConfig = { commitment: "confirmed" };

/**
 * Wraps the app in the Solana connection (through the page's own `/api/rpc` relay, so the RPC provider's key stays on the
 * server), the wallet (Wallet Standard autodetect, reconnecting to the last wallet) and the connect-wallet modal. Wallet
 * modal styles are in globals.css.
 */
export function Providers({ children, endpoint = rpcEndpoint() }: { children: ReactNode; endpoint?: string }) {
  return (
    <ConnectionProvider endpoint={endpoint} config={CONNECTION_CONFIG}>
      <WalletProvider wallets={WALLET_ADAPTERS} autoConnect>
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
