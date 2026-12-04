// Reads the three pinned shard-0 Pyth push-oracle feed accounts on devnet and
// prints price, exponent, publish_time, age and verification level.
// Exits 1 if any feed is older than MAX_AGE_SECS (or cannot be read).
//
//   npx tsx scripts/read-prices.ts
import { Connection, PublicKey } from "@solana/web3.js";
import { DEFAULT_RECEIVER_PROGRAM_ID } from "@pythnetwork/pyth-solana-receiver";
import {
  assertPinnedAddresses,
  decodePriceUpdateV2,
  loadDevnetConfig,
  loadEnv,
  MARKETS,
  mask,
  PINNED_FEEDS,
  PINNED_PUSH_ORACLE_ID,
  PINNED_SHARD_ID,
} from "./lib/pyth.ts";

const MAX_AGE_SECS = 30;

function formatPrice(price: bigint, exponent: number): string {
  const negative = price < 0n;
  const digits = (negative ? -price : price).toString();
  const sign = negative ? "-" : "";
  if (exponent >= 0) return `${sign}${digits}${"0".repeat(exponent)}`;
  const scale = -exponent;
  const padded = digits.padStart(scale + 1, "0");
  return `${sign}${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
}

async function main(): Promise<number> {
  loadEnv();
  const rpc = process.env.HELIUS_RPC_URL ?? "https://api.devnet.solana.com";
  const connection = new Connection(rpc, "confirmed");

  // 1. The address-match check: SDK derivation == what the program pins.
  assertPinnedAddresses();
  console.log(`address check: shard ${PINNED_SHARD_ID} push-oracle PDAs of all 3 feeds equal the pinned constants`);

  // 2. The push-oracle program exists and is executable.
  const oracleInfo = await connection.getAccountInfo(new PublicKey(PINNED_PUSH_ORACLE_ID));
  if (!oracleInfo?.executable) {
    console.error(`push oracle ${PINNED_PUSH_ORACLE_ID} is missing or not executable on this cluster`);
    return 1;
  }
  console.log(`push oracle ${PINNED_PUSH_ORACLE_ID}: executable, owner ${oracleInfo.owner.toBase58()}`);

  // 3. The config file agrees with the pinned constants.
  const config = loadDevnetConfig();
  if (config.pythShardId !== PINNED_SHARD_ID || config.pythPushOracleId !== PINNED_PUSH_ORACLE_ID) {
    console.error("config/devnet.json disagrees with the pinned shard / push oracle");
    return 1;
  }
  for (const market of MARKETS) {
    const pinned = PINNED_FEEDS[market];
    const cfg = config.feeds[market];
    if (cfg?.id !== pinned.id || cfg?.account !== pinned.account) {
      console.error(`config/devnet.json ${market} feed disagrees with the pinned feed`);
      return 1;
    }
  }

  // 4. Read the feed accounts. Age is measured against the cluster clock
  // (what the program sees), with the local clock printed for reference.
  const accounts = await connection.getMultipleAccountsInfo(MARKETS.map((m) => new PublicKey(PINNED_FEEDS[m].account)));
  const slot = await connection.getSlot("confirmed");
  const chainTime = (await connection.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
  console.log(
    `cluster slot ${slot}, cluster time ${chainTime} (${new Date(chainTime * 1000).toISOString()}), local time ${Math.floor(Date.now() / 1000)}`,
  );

  let stale = 0;
  let notFull = 0;
  MARKETS.forEach((market, i) => {
    const { account, id } = PINNED_FEEDS[market];
    const info = accounts[i];
    if (!info) {
      console.log(`${market}/USD  ${account}  MISSING`);
      stale++;
      return;
    }
    const update = decodePriceUpdateV2(info.data);
    if (update.feedId !== id) {
      console.log(`${market}/USD  ${account}  WRONG FEED ID ${update.feedId}`);
      stale++;
      return;
    }
    const age = chainTime - update.publishTime;
    const level =
      update.verificationLevel === "Partial"
        ? `Partial{num_signatures: ${update.numSignatures}}`
        : update.verificationLevel;
    const flag = age > MAX_AGE_SECS ? "  STALE" : "";
    if (age > MAX_AGE_SECS) stale++;
    if (update.verificationLevel !== "Full") notFull++;
    console.log(
      `${market}/USD  account=${account}  owner=${info.owner.toBase58()}` +
        `${info.owner.equals(DEFAULT_RECEIVER_PROGRAM_ID) ? "" : "  (NOT the Pyth Receiver)"}\n` +
        `         price=${update.price} exponent=${update.exponent} (= ${formatPrice(update.price, update.exponent)})` +
        ` conf=${update.conf}\n` +
        `         publish_time=${update.publishTime} (${new Date(update.publishTime * 1000).toISOString()})` +
        ` age=${age}s${flag}\n` +
        `         verification_level=${level} posted_slot=${update.postedSlot} write_authority=${update.writeAuthority}`,
    );
  });

  if (notFull > 0) console.log(`NOTE: ${notFull} feed(s) are not VerificationLevel::Full, which the program requires`);
  if (stale > 0) {
    console.error(`FAIL: ${stale} feed(s) older than ${MAX_AGE_SECS}s (or unreadable)`);
    return 1;
  }
  console.log(`OK: all feeds fresher than ${MAX_AGE_SECS}s`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(mask(err instanceof Error ? (err.stack ?? err.message) : String(err)));
    process.exit(1);
  },
);
