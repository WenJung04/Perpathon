// Asks the PREDICT devnet faucet for 1,000 mUSDC (once per wallet per hour)
// and prints the wallet's mUSDC balance.
//
//   npx tsx scripts/faucet.ts <pubkey>
import { PublicKey } from "@solana/web3.js";
import { formatUsdc, getConnection, loadConfig, mask, requestFaucet, sleep, usdcBalance } from "./lib/client.ts";

async function main(): Promise<number> {
  const arg = process.argv[2];
  if (!arg) {
    console.error("usage: npx tsx scripts/faucet.ts <pubkey>");
    return 1;
  }
  let wallet: PublicKey;
  try {
    wallet = new PublicKey(arg);
  } catch {
    console.error(`not a public key: ${arg}`);
    return 1;
  }

  const config = loadConfig();
  const connection = getConnection(config);
  const before = await usdcBalance(connection, wallet);
  console.log(`mUSDC before: ${formatUsdc(before)}`);

  const result = await requestFaucet(wallet);
  console.log(`faucet: sent ${result.amount ?? "?"} mUSDC, signature ${result.signature ?? "(none)"}`);

  // The faucet answers once its transaction is sent; wait for the balance to move.
  let after = before;
  for (let attempt = 0; attempt < 15 && after === before; attempt++) {
    await sleep(2_000);
    after = await usdcBalance(connection, wallet);
  }
  console.log(`mUSDC after:  ${formatUsdc(after)}`);
  return after > before ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(mask(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  },
);
