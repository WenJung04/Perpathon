// The browser side of POST /api/faucet (app/api/faucet/route.ts): test mUSDC for a wallet.

/** A refusal or failure whose message is fit to show as is (the route sanitises what the upstream faucet said). */
export class FaucetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FaucetError";
  }
}

export const FAUCET_UNREACHABLE = "Could not reach the faucet, try again";
const FAUCET_FAILED = "The faucet said no";

/** Asks the faucet for test USDC for `wallet` (base58). Resolves when it paid out; throws a `FaucetError` otherwise. */
export async function requestTestUsdc(wallet: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl("/api/faucet", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet }),
    });
  } catch {
    throw new FaucetError(FAUCET_UNREACHABLE);
  }
  const body = (await response.json().catch(() => null)) as { ok?: unknown; error?: unknown } | null;
  if (response.ok && body?.ok === true) return;
  throw new FaucetError(typeof body?.error === "string" && body.error.trim() !== "" ? body.error : FAUCET_FAILED);
}
