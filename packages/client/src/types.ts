// Types and pure helpers shared by the browser, the API routes and the scripts.
import type { BN } from "@anchor-lang/core";
import type { PublicKey } from "@solana/web3.js";

export const MARKETS = ["SOL", "BTC", "ETH"] as const;
export type Market = (typeof MARKETS)[number];

/** Market indices of `trade`: SOL 0, BTC 1, ETH 2 (the program maps them to the Pro feed IDs 6, 1, 2). */
export const MARKET_INDEX: Record<Market, number> = { SOL: 0, BTC: 1, ETH: 2 };

/** A u64 or i64 argument, in any form callers have at hand. */
export type U64 = BN | bigint | number | string;

// ---------------------------------------------------------------------------
// Pyth Pro prices

/** A price as Pyth publishes it: `price × 10^exponent` USD. The mantissa is a decimal string so that it survives JSON. */
export type FeedPrice = { price: string; exponent: number };

/**
 * A signed Pyth Pro price update, serialisable (the `/api/price` route returns it as JSON).
 * Fetch it right before the transaction that uses it: the program accepts a trade price up to
 * 10 s old and a liquidation or checkpoint price up to 5 s old.
 */
export type ProUpdate = {
  /**
   * The Solana-format signed message in hex: magic, signature, public key, payload size and payload.
   * It goes into the instruction as `price_message`, and an ed25519 instruction verifies the same bytes.
   */
  messageHex: string;
  /** When Pyth published the update, in microseconds since the Unix epoch, as a decimal string. */
  timestampUs: string;
  /** USD per unit (for display; floats). */
  prices: Record<Market, number>;
  /** The exact mantissa and exponent of each feed: what the program's maths and `marksE6` use. */
  feeds: Record<Market, FeedPrice>;
};

/** The mark of a price in e6 USD, floored as the program does. */
export function markE6({ price, exponent }: FeedPrice): bigint {
  const shift = 6 + exponent;
  const mantissa = BigInt(price);
  return shift >= 0 ? mantissa * 10n ** BigInt(shift) : mantissa / 10n ** BigInt(-shift);
}

/** The marks of an update in e6 USD, as the program normalises them (floored), for sizing trades and equity. */
export function marksE6(update: ProUpdate): Record<Market, bigint> {
  return { SOL: markE6(update.feeds.SOL), BTC: markE6(update.feeds.BTC), ETH: markE6(update.feeds.ETH) };
}

/** The signed message as bytes, ready to go into an instruction. */
export function messageBytes(update: ProUpdate): Buffer {
  return Buffer.from(update.messageHex, "hex");
}

/** Age of an update in seconds against the local clock (negative if it is ahead). */
export function ageSecs(update: ProUpdate, nowMs: number = Date.now()): number {
  return (nowMs * 1000 - Number(update.timestampUs)) / 1e6;
}

// ---------------------------------------------------------------------------
// Leagues

export const LEAGUE_STATUS = ["REGISTRATION", "LIVE", "FINISHED", "CANCELLED"] as const;
export const SLOT_STATUS = ["EMPTY", "ALIVE", "LIQUIDATED", "CUT", "SURVIVOR"] as const;
export type LeagueStatus = (typeof LEAGUE_STATUS)[number];
export type SlotStatus = (typeof SLOT_STATUS)[number];

/** The numeric codes the program stores. */
export const [REGISTRATION, LIVE, FINISHED, CANCELLED] = [0, 1, 2, 3] as const;
export const [EMPTY, ALIVE, LIQUIDATED, CUT, SURVIVOR] = [0, 1, 2, 3, 4] as const;

/** A position in one market: `size` in base units e6 (negative is short), `entry` the entry mark in e6 USD. */
export type PositionView = { size: bigint; entry: bigint };

/** One player of a league. Money is in base units (6 decimals); `cash`, `finalEquity` and `stageNotional` are chips, also e6. */
export type SlotView = {
  /** The index in the league's `players`, which is also the join order. */
  index: number;
  owner: PublicKey;
  /** The pm-AMM survival market of this slot, or `null` if none was created. */
  spectatorMarket: PublicKey | null;
  cash: bigint;
  positions: Record<Market, PositionView>;
  finalEquity: bigint;
  /** Notional traded in the current stage; 10,000 chips (1e10) make a player active. */
  stageNotional: bigint;
  status: SlotStatus;
  /** The checkpoint at which a CUT or LIQUIDATED player went out. */
  outAtCheckpoint: number;
  claimed: boolean;
  joinIndex: number;
};

/** A decoded `League` account, in camelCase. Timestamps are Unix seconds; u64 amounts and ids are bigint. */
export type LeagueView = {
  creator: PublicKey;
  mint: PublicKey;
  leagueId: bigint;
  buyIn: bigint;
  startTs: number;
  checkpointInterval: number;
  stageStartTs: number;
  pot: bigint;
  totalFinalEquity: bigint;
  tradeCount: bigint;
  volumeNotional: bigint;
  cutBps: number;
  maxLeverage: number;
  maintBps: number;
  creatorFeeBps: number;
  numCheckpoints: number;
  checkpointsDone: number;
  status: LeagueStatus;
  playerCount: number;
  creatorFeeClaimed: boolean;
  /** The newest price timestamp the league has accepted, in microseconds. Prices may not go back before it. */
  lastPriceTsUs: bigint;
  /** The joined players, `playerCount` of them, in join order. */
  players: SlotView[];
};

// ---------------------------------------------------------------------------
// Formatting

/** mUSDC base units (6 decimals) as a decimal string without trailing zeros. */
export function formatUsdc(baseUnits: bigint): string {
  const negative = baseUnits < 0n;
  const abs = negative ? -baseUnits : baseUnits;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${abs / 1_000_000n}${frac ? `.${frac}` : ""}`;
}

export function formatSol(lamports: number | bigint): string {
  return (Number(lamports) / 1e9).toFixed(4);
}
