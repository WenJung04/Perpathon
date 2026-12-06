import { relayRpc } from "@/lib/server/rpc-relay";

// POST /api/rpc  <- one JSON-RPC 2.0 call from this site's own pages  ->  the RPC provider's answer.
// The browser's Solana connection points here, so the provider's URL (and its API key, `RPC_UPSTREAM_URL`) never leaves the
// server. Everything it checks and limits is in lib/server/rpc-relay.ts. The answers are JSON-RPC ones, as web3.js reads them:
//   200  { result } or { error }   what the node said (the URL and key scrubbed out of it)
//   400  { error }                 not one JSON-RPC call, or parameters the app would never send
//   403  { error }                 not from this site, a method the app does not call, or a transaction that is not Perpathon's
//   413  { error }                 over 8 KB
//   429  { error }                 too many calls from this address, or from everyone; `retry-after` says when
//   502/504 { error }              the node is down or too slow; the same generic message whatever the cause
// Only POST is exported, so Next answers every other verb with 405.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return relayRpc(request);
}
