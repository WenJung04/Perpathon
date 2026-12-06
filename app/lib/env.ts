// Public environment only: everything here ends up in the browser bundle. Server-only secrets
// (the Pyth Pro key, the RPC provider's URL) are never read in this file or anywhere the browser can reach.

export const DEFAULT_RPC_URL = "https://api.devnet.solana.com";

/** Where the page's own server relays RPC calls to the provider (app/api/rpc/route.ts); the provider's key stays there. */
export const RPC_RELAY_PATH = "/api/rpc";

/** `NEXT_PUBLIC_RPC_URL` when it is an http(s) URL, else null. It is public: only ever a throwaway key. */
export function explicitRpcUrl(raw?: string): string | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:" ? value : null;
  } catch {
    return null;
  }
}

// Next inlines `process.env.NEXT_PUBLIC_*` only where it is written out in full.
const EXPLICIT_RPC_URL = explicitRpcUrl(process.env.NEXT_PUBLIC_RPC_URL);

const pageOrigin = (): string | null => (typeof window === "undefined" ? null : window.location.origin);

/**
 * The endpoint of the browser's connection: `NEXT_PUBLIC_RPC_URL` if one is set, else the relay on the page's own origin
 * (web3.js needs an absolute URL). With no page (the server renders the page, nothing is read there) any valid URL will do.
 */
export function rpcEndpoint(explicit: string | undefined = EXPLICIT_RPC_URL ?? undefined, origin: string | null = pageOrigin()): string {
  return explicitRpcUrl(explicit) ?? (origin ? `${origin}${RPC_RELAY_PATH}` : DEFAULT_RPC_URL);
}
