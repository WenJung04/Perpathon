// Shared devnet Pyth helpers: .env loading, the pinned shard-0 push-oracle
// accounts, and the PriceUpdateV2 account layout.
import { readFileSync } from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { Wallet } from "@anchor-lang/core";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import {
  DEFAULT_PUSH_ORACLE_PROGRAM_ID,
  getPriceFeedAccountForProgram,
  PythSolanaReceiver,
} from "@pythnetwork/pyth-solana-receiver";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

/** Loads `<repo>/.env` (git-ignored). Existing process env wins. */
export function loadEnv(): void {
  dotenv.config({ path: path.join(REPO_ROOT, ".env"), quiet: true });
}

/** Env var that must be set, or a readable error that names it. */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set. Copy .env.example to .env and fill it in.`);
  }
  return value;
}

/** Hides RPC api keys and the Hermes token anywhere they appear in text. */
export function mask(text: string): string {
  let out = text.replace(/(api-key=)[^&\s"')]+/gi, "$1***");
  const token = process.env.PYTH_API_KEY;
  if (token && token.length >= 8) out = out.split(token).join("***");
  return out;
}

// What programs/perpathon/src/constants.rs pins. The feed accounts are the
// shard-0 push-oracle PDAs of these feed IDs.
export const PINNED_SHARD_ID = 0;
export const PINNED_PUSH_ORACLE_ID = "pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT";

export const MARKETS = ["SOL", "BTC", "ETH"] as const;
export type Market = (typeof MARKETS)[number];

export const PINNED_FEEDS: Record<Market, { id: string; account: string }> = {
  SOL: {
    id: "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
    account: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE",
  },
  BTC: {
    id: "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
    account: "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo",
  },
  ETH: {
    id: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
    account: "42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC",
  },
};

/**
 * Derives the shard-0 push-oracle feed account of each pinned feed three ways
 * (`PythSolanaReceiver.getPriceFeedAccountAddress`, the SDK's standalone
 * `getPriceFeedAccountForProgram`, and a hand-rolled PDA) and requires all of
 * them to equal the address the program pins. Throws on any mismatch.
 */
export function assertPinnedAddresses(): void {
  if (DEFAULT_PUSH_ORACLE_PROGRAM_ID.toBase58() !== PINNED_PUSH_ORACLE_ID) {
    throw new Error(
      `SDK push oracle ${DEFAULT_PUSH_ORACLE_PROGRAM_ID.toBase58()} != pinned ${PINNED_PUSH_ORACLE_ID}`,
    );
  }
  const oracle = new PublicKey(PINNED_PUSH_ORACLE_ID);
  // Throwaway wallet and an unused connection: the address helper makes no RPC calls.
  const receiver = new PythSolanaReceiver({
    connection: new Connection("http://127.0.0.1:8899"),
    wallet: new Wallet(Keypair.generate()) as never,
  });
  for (const market of MARKETS) {
    const { id, account } = PINNED_FEEDS[market];
    const viaMethod = receiver.getPriceFeedAccountAddress(PINNED_SHARD_ID, id).toBase58();
    const viaSdk = getPriceFeedAccountForProgram(PINNED_SHARD_ID, id, oracle).toBase58();
    const shard = Buffer.alloc(2);
    shard.writeUInt16LE(PINNED_SHARD_ID);
    const viaPda = PublicKey.findProgramAddressSync([shard, Buffer.from(id, "hex")], oracle)[0].toBase58();
    if (viaMethod !== account || viaSdk !== account || viaPda !== account) {
      throw new Error(
        `${market} feed account mismatch: pinned ${account}, method ${viaMethod}, sdk ${viaSdk}, pda ${viaPda}`,
      );
    }
  }
}

export type DevnetConfig = {
  rpc: string;
  perpathonProgramId: string;
  pmAmmProgramId: string;
  mint: string;
  pythPushOracleId: string;
  pythShardId: number;
  feeds: Record<Market, { id: string; account: string }>;
  verificationLevel: "Full" | "Partial";
};

export function loadDevnetConfig(): DevnetConfig {
  return JSON.parse(readFileSync(path.join(REPO_ROOT, "config", "devnet.json"), "utf8")) as DevnetConfig;
}

export type PriceUpdate = {
  writeAuthority: string;
  verificationLevel: "Full" | "Partial";
  numSignatures: number | null;
  feedId: string;
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: number;
  prevPublishTime: number;
  emaPrice: bigint;
  emaConf: bigint;
  postedSlot: bigint;
};

// sha256("account:PriceUpdateV2")[0..8], the Anchor account discriminator.
const PRICE_UPDATE_V2_DISCRIMINATOR = Buffer.from([34, 241, 35, 99, 157, 126, 244, 205]);

/**
 * Decodes a `PriceUpdateV2` account (pyth-solana-receiver-sdk layout, borsh):
 * 8 discriminator | 32 write_authority | verification_level (tag 0 = Partial
 * with a u8 num_signatures, tag 1 = Full) | feed_id 32 | price i64 | conf u64 |
 * exponent i32 | publish_time i64 | prev_publish_time i64 | ema_price i64 |
 * ema_conf u64 | posted_slot u64.
 */
export function decodePriceUpdateV2(data: Buffer): PriceUpdate {
  if (!data.subarray(0, 8).equals(PRICE_UPDATE_V2_DISCRIMINATOR)) {
    throw new Error("account is not a PriceUpdateV2 (discriminator mismatch)");
  }
  let o = 8;
  const writeAuthority = new PublicKey(data.subarray(o, o + 32)).toBase58();
  o += 32;
  const tag = data.readUInt8(o);
  o += 1;
  let verificationLevel: "Full" | "Partial";
  let numSignatures: number | null = null;
  if (tag === 0) {
    verificationLevel = "Partial";
    numSignatures = data.readUInt8(o);
    o += 1;
  } else if (tag === 1) {
    verificationLevel = "Full";
  } else {
    throw new Error(`unknown verification level tag ${tag}`);
  }
  const feedId = data.subarray(o, o + 32).toString("hex");
  o += 32;
  const price = data.readBigInt64LE(o);
  o += 8;
  const conf = data.readBigUInt64LE(o);
  o += 8;
  const exponent = data.readInt32LE(o);
  o += 4;
  const publishTime = Number(data.readBigInt64LE(o));
  o += 8;
  const prevPublishTime = Number(data.readBigInt64LE(o));
  o += 8;
  const emaPrice = data.readBigInt64LE(o);
  o += 8;
  const emaConf = data.readBigUInt64LE(o);
  o += 8;
  const postedSlot = data.readBigUInt64LE(o);
  return {
    writeAuthority,
    verificationLevel,
    numSignatures,
    feedId,
    price,
    conf,
    exponent,
    publishTime,
    prevPublishTime,
    emaPrice,
    emaConf,
    postedSlot,
  };
}
