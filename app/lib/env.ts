// Public environment only: everything here ends up in the browser bundle. Server-only secrets
// (the Pyth Pro key, the Helius RPC URL) are never read in this file or anywhere the browser can reach.

export const DEFAULT_RPC_URL = "https://api.devnet.solana.com";

/** The RPC endpoint for the browser: `NEXT_PUBLIC_RPC_URL`, or devnet's public node if it is unset or not an http(s) URL. */
export function publicRpcUrl(raw?: string): string {
  const value = raw?.trim();
  if (!value) return DEFAULT_RPC_URL;
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:" ? value : DEFAULT_RPC_URL;
  } catch {
    return DEFAULT_RPC_URL;
  }
}

// Next inlines `process.env.NEXT_PUBLIC_*` only where it is written out in full.
export const RPC_URL = publicRpcUrl(process.env.NEXT_PUBLIC_RPC_URL);
