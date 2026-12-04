// Fetches one Pyth Pro update (SOL, BTC, ETH) and prints the prices and how old
// the update is. It also checks that the Pro accounts the program pins exist on
// the cluster. Exits 1 on any error, or if the update is older than 5 s (the
// longest a liquidation or a checkpoint accepts).
//
//   npm run read-prices
//
// Needs PYTH_API_KEY in .env. The key stays on this side: never put it in
// frontend code.
import { Connection, PublicKey } from "@solana/web3.js";
import { ageSecs, fetchProUpdate, loadDevnetConfig, loadEnv, marksE6, MARKETS, mask, messageBytes } from "./lib/pyth.ts";

const MAX_AGE_SECS = 5;

/** `price × 10^exponent` as a decimal string, without rounding. */
function formatPrice(price: bigint, exponent: number): string {
  const digits = price.toString();
  if (exponent >= 0) return `${digits}${"0".repeat(exponent)}`;
  const padded = digits.padStart(-exponent + 1, "0");
  return `${padded.slice(0, exponent)}.${padded.slice(exponent)}`;
}

async function checkAccounts(): Promise<boolean> {
  const { programId, storage, treasury } = loadDevnetConfig().pythPro;
  const connection = new Connection(process.env.HELIUS_RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
  const infos = await connection.getMultipleAccountsInfo([programId, storage, treasury].map((k) => new PublicKey(k)));
  const [program, store, treasuryInfo] = infos;
  let ok = true;
  if (!program?.executable) {
    console.error(`Pro program ${programId} is missing or not executable on this cluster`);
    ok = false;
  }
  if (!store || !store.owner.equals(new PublicKey(programId))) {
    console.error(`Pro storage ${storage} is missing or not owned by the Pro program`);
    ok = false;
  }
  if (!treasuryInfo) {
    console.error(`Pro treasury ${treasury} does not exist on this cluster`);
    ok = false;
  }
  if (ok) console.log(`pinned Pro accounts exist: program ${programId}, storage ${storage}, treasury ${treasury}`);
  return ok;
}

async function main(): Promise<number> {
  loadEnv();
  const update = await fetchProUpdate();
  const marks = marksE6(update);
  const age = ageSecs(update);
  console.log(
    `Pyth Pro update at ${update.timestampUs} us (${new Date(Number(BigInt(update.timestampUs) / 1000n)).toISOString()}), ` +
      `age ${age.toFixed(2)} s, message ${messageBytes(update).length} bytes`,
  );
  for (const market of MARKETS) {
    const feed = update.feeds[market];
    console.log(
      `${market}/USD  ${formatPrice(BigInt(feed.price), feed.exponent)}  ` +
        `(mantissa ${feed.price}, exponent ${feed.exponent}, mark ${marks[market]} e6)`,
    );
  }
  const accountsOk = await checkAccounts();
  if (age > MAX_AGE_SECS) {
    console.error(`FAIL: the update is ${age.toFixed(2)} s old (limit ${MAX_AGE_SECS} s)`);
    return 1;
  }
  if (!accountsOk) return 1;
  console.log(`OK: update younger than ${MAX_AGE_SECS} s`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(mask(error instanceof Error ? (error.stack ?? error.message) : String(error)));
    process.exitCode = 1;
  },
);
