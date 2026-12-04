// The race maths: pure, no React, no network. Everything here mirrors the program (programs/perpathon/src/math.rs
// and instructions/run_checkpoint.rs) on the same integers, so the leaderboard shows the cut the checkpoint will make.
//
// Units are the program's: prices, chips and PnL are e6 fixed point (bigint); sizes are base-asset e6, negative short.
// Products are truncated toward zero after the division by 1e6, as the program's i128 maths does.
import { MARKETS, type LeagueView, type Market, type PositionView, type SlotView } from "@perpathon/client";
import type { PublicKey } from "@solana/web3.js";

/** Marks in e6 USD (see `marksE6` in `@perpathon/client`). */
export type Marks = Record<Market, bigint>;
/** What the equity maths need of a slot: its cash and positions (a `SlotView`, or the result of `applyTrade`). */
export type Account = Pick<SlotView, "cash" | "positions">;

const E6 = 1_000_000n;
const BPS = 10_000n;

/** Every runner starts with 10,000 chips (constants.rs `START_CHIPS_E6`). */
export const START_CHIPS_E6 = 10_000n * E6;
/** A runner is active in a stage once they have traded this much notional: 10,000 chips (`ACTIVE_STAGE_NOTIONAL_E6`). */
export const ACTIVE_STAGE_NOTIONAL_E6 = 10_000n * E6;
/** The smallest trade: 100 chips of notional (`MIN_TRADE_NOTIONAL_E6`). */
export const MIN_TRADE_NOTIONAL_E6 = 100n * E6;
/** The taker fee, in bps of the traded notional (`TAKER_FEE_BPS`). */
export const TAKER_FEE_BPS = 5n;

const abs = (n: bigint): bigint => (n < 0n ? -n : n);
const mulE6 = (a: bigint, b: bigint): bigint => (a * b) / E6; // BigInt division truncates toward zero, like Rust's

// ---------------------------------------------------------------------------
// Equity, notional, margin

/** `sum |size| * mark`, in e6 chips (math.rs `notional`). */
export function notionalOf(slot: Account, marks: Marks): bigint {
  return MARKETS.reduce((total, m) => total + mulE6(abs(slot.positions[m].size), marks[m]), 0n);
}

/** `cash + sum size * (mark - entry)`: cash plus unrealised PnL, in e6 chips (math.rs `equity`). */
export function equityOf(slot: Account, marks: Marks): bigint {
  return MARKETS.reduce(
    (total, m) => total + mulE6(slot.positions[m].size, marks[m] - slot.positions[m].entry),
    slot.cash,
  );
}

/** Liquidatable when equity is not positive or below the maintenance share of the notional (math.rs `is_liquidatable`). */
export function isLiquidatable(equity: bigint, notional: bigint, maintBps: number): boolean {
  return equity <= 0n || equity * BPS < notional * BigInt(maintBps);
}

/** A trade is allowed when post-trade equity is positive and leverage stays within the maximum, or it does not add notional. */
export function marginOk(postEquity: bigint, postNotional: bigint, preNotional: bigint, maxLeverage: number): boolean {
  return postEquity > 0n && (postNotional <= postEquity * BigInt(maxLeverage) || postNotional <= preNotional);
}

// ---------------------------------------------------------------------------
// Trades (what the ticket previews)

export type Trade = { market: Market; /** base units e6, negative sells */ sizeDelta: bigint };
export type TradeResult = {
  cash: bigint;
  positions: Record<Market, PositionView>;
  /** The fee charged, e6 chips. */
  fee: bigint;
  /** Notional of the fill, e6 chips. */
  traded: bigint;
  /** PnL realised by the part of the fill that closes (e6 chips). */
  realized: bigint;
};

/** One fill at `price` (e6) against a position: math.rs `apply_fill`. Returns the new position and the realised PnL. */
function applyFill(pos: PositionView, delta: bigint, price: bigint): { position: PositionView; realized: bigint } {
  const size = pos.size;
  const newSize = size + delta;
  if (size === 0n || (size > 0n) === (delta > 0n)) {
    // Opening or adding: weighted-average entry, truncated.
    const held = abs(size);
    const added = abs(delta);
    return { position: { size: newSize, entry: (held * pos.entry + added * price) / (held + added) }, realized: 0n };
  }
  // Reducing, closing or flipping.
  const closed = abs(size) < abs(delta) ? abs(size) : abs(delta);
  const realized = mulE6(size > 0n ? closed : -closed, price - pos.entry);
  const entry = newSize === 0n ? 0n : (newSize > 0n) === (size > 0n) ? pos.entry : price;
  return { position: { size: newSize, entry }, realized };
}

/**
 * A fill of `trade` at the current mark, as `trade` settles it: realised PnL and the 5 bps taker fee go through cash, the
 * position is re-averaged, reduced or flipped. Does not check the margin rules (use `marginOk` and `leverageAfter`).
 */
export function applyTrade(slot: Account, trade: Trade, marks: Marks): TradeResult {
  if (trade.sizeDelta === 0n) throw new Error("zero size trade");
  const mark = marks[trade.market];
  const { position, realized } = applyFill(slot.positions[trade.market], trade.sizeDelta, mark);
  const traded = mulE6(abs(trade.sizeDelta), mark);
  const fee = (traded * TAKER_FEE_BPS) / BPS;
  return {
    cash: slot.cash + realized - fee,
    positions: { ...slot.positions, [trade.market]: position },
    fee,
    traded,
    realized,
  };
}

/** Notional over equity after `trade` fills at the marks (0 when flat, `Infinity` when equity is not positive). */
export function leverageAfter(slot: Account, trade: Trade, marks: Marks): number {
  const after = applyTrade(slot, trade, marks);
  const equity = equityOf(after, marks);
  const notional = notionalOf(after, marks);
  if (notional === 0n) return 0;
  if (equity <= 0n) return Infinity;
  return Number(notional) / Number(equity);
}

/**
 * The price of `market` (USD per unit) at which the slot falls to the maintenance margin and becomes liquidatable,
 * with the other markets held at their current marks. `null` when there is no position in `market`, or when no
 * non-negative price gets there (a long with enough cash to survive a fall to zero, say).
 *
 * Solves `equity(p) * 10_000 = notional(p) * maintBps` for `p` on the position's own market, where
 * `equity(p) = equity + size * (p - mark)` and `notional(p) = otherNotional + |size| * p`.
 */
export function liquidationPrice(slot: Account, market: Market, marks: Marks, maintBps: number): number | null {
  const size = slot.positions[market].size;
  if (size === 0n) return null;
  const maint = BigInt(maintBps);
  const equity = equityOf(slot, marks);
  const others = MARKETS.filter((m) => m !== market).reduce((total, m) => total + mulE6(abs(slot.positions[m].size), marks[m]), 0n);
  const numerator = maint * E6 * others - BPS * E6 * equity + BPS * size * marks[market];
  const denominator = BPS * size - maint * abs(size);
  if (denominator === 0n) return null;
  const price = numerator / denominator; // e6 USD
  return price > 0n ? Number(price) / 1e6 : null;
}

/** How much more notional (e6 chips) the runner must trade this stage to count as active. 0 once they do. */
export function stageNotionalNeeded(slot: Pick<SlotView, "stageNotional">): bigint {
  return slot.stageNotional >= ACTIVE_STAGE_NOTIONAL_E6 ? 0n : ACTIVE_STAGE_NOTIONAL_E6 - slot.stageNotional;
}

// ---------------------------------------------------------------------------
// The checkpoint cut

/** One alive runner as the checkpoint ranks them (math.rs `RankEntry`). */
export type RankEntry = { slot: number; equity: bigint; active: boolean; joinIndex: number };

const cmp = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);
/** Lowest equity first; on a tie the later joiner first, so the earlier joiner is the one who survives. */
const cutOrder = (a: RankEntry, b: RankEntry): number => cmp(a.equity, b.equity) || b.joinIndex - a.joinIndex;

/**
 * The slots eliminated at a checkpoint (math.rs `select_cuts`). Idle runners (not active this stage) are all cut. Of the
 * active, the bottom `ceil(n * cutBps / 10_000)` by equity are cut: at least one, never all, ties to the later joiner.
 * If nobody is active only the best equity survives (the earliest joiner on a tie). A lone runner is never cut.
 */
export function selectCuts(alive: RankEntry[], cutBps: number): number[] {
  if (alive.length <= 1) return [];
  const active = alive.filter((e) => e.active);
  const idle = alive.filter((e) => !e.active);

  if (active.length === 0) {
    const keep = alive.reduce((best, e) => (cutOrder(e, best) > 0 ? e : best));
    return alive.filter((e) => e.slot !== keep.slot).map((e) => e.slot);
  }

  const cuts = idle.map((e) => e.slot);
  if (active.length >= 2) {
    const wanted = Math.floor((active.length * cutBps + 9_999) / 10_000); // ceil(n * cutBps / 10_000)
    const count = Math.min(Math.max(wanted, 1), active.length - 1);
    cuts.push(...[...active].sort(cutOrder).slice(0, count).map((e) => e.slot));
  }
  return cuts;
}

// ---------------------------------------------------------------------------
// The leaderboard

export type RowStatus = "safe" | "below" | "idle" | "out" | "survivor";

export type RankedRow = {
  /** The slot index in the league (join order). */
  slot: number;
  /** The runner's number: slot + 1, three digits ("001"). */
  bib: string;
  owner: PublicKey;
  /** Position in this list, from 1. */
  rank: number;
  /** Equity at the marks (a finished runner's final chips), in whole chips. */
  chips: number;
  /** The same in e6, exact. */
  equity: bigint;
  /** Chips against the 10,000 they started with, in percent. */
  changePct: number;
  /** Notional traded this stage, in whole chips. */
  stageVolume: number;
  /** Has traded the 10,000 chips that make a runner active (alive runners only). */
  active: boolean;
  /**
   * - `safe`: alive and kept if the stage closed now
   * - `below`: alive, active, and on the wrong side of the cut line (or liquidatable)
   * - `idle`: alive and under 10,000 chips of stage volume (cut first unless nobody is active)
   * - `out`: cut or liquidated at an earlier checkpoint
   * - `survivor`: finished the race
   */
  status: RowStatus;
  /** Alive and the checkpoint would take them out now (the rows below the cut line). */
  wouldCut: boolean;
  /** Below maintenance margin at these marks: anyone can liquidate them (the checkpoint does it before ranking). */
  liquidatable: boolean;
  /** The dashed cut line goes above this row. */
  cutBefore: boolean;
};

/**
 * The race table at `marks`. The order is the order the checkpoint would keep people in: first those who would be kept
 * (best equity first, the earlier joiner first on a tie), then the cut line, then those who would be cut (idle and the
 * bottom of the active, best equity first), then the liquidatable; runners already out come last. Survivors of a
 * finished race come first.
 *
 * Liquidatable runners are liquidated before the ranking and so are left out of it, exactly as `run_checkpoint` does.
 * Outside a LIVE league there is no cut: alive runners are all `safe` and there is no line.
 */
export function rankSlots(league: LeagueView, marks: Marks): RankedRow[] {
  const live = league.status === "LIVE";
  const info = league.players.map((slot) => {
    const equity = equityOf(slot, marks);
    const liquidatable = live && slot.status === "ALIVE" && isLiquidatable(equity, notionalOf(slot, marks), league.maintBps);
    return { slot, equity, liquidatable, active: slot.status === "ALIVE" && slot.stageNotional >= ACTIVE_STAGE_NOTIONAL_E6 };
  });
  type Info = (typeof info)[number];

  const ranked: RankEntry[] = info
    .filter((i) => i.slot.status === "ALIVE" && !i.liquidatable)
    .map((i) => ({ slot: i.slot.index, equity: i.equity, active: i.active, joinIndex: i.slot.joinIndex }));
  const cut = new Set(live ? selectCuts(ranked, league.cutBps) : []);

  const best = (a: Info, b: Info) => cmp(b.equity, a.equity) || a.slot.joinIndex - b.slot.joinIndex;
  const alive = info.filter((i) => i.slot.status === "ALIVE");
  const survivors = info.filter((i) => i.slot.status === "SURVIVOR").sort(best);
  const kept = alive.filter((i) => !i.liquidatable && !cut.has(i.slot.index)).sort(best);
  const cutNow = alive.filter((i) => !i.liquidatable && cut.has(i.slot.index)).sort(best);
  const liquidatable = alive.filter((i) => i.liquidatable).sort(best);
  const out = info
    .filter((i) => i.slot.status === "CUT" || i.slot.status === "LIQUIDATED")
    .sort((a, b) => b.slot.outAtCheckpoint - a.slot.outAtCheckpoint || best(a, b));

  const statusOf = (i: Info): RowStatus => {
    switch (i.slot.status) {
      case "SURVIVOR":
        return "survivor";
      case "CUT":
      case "LIQUIDATED":
      case "EMPTY":
        return "out";
      case "ALIVE":
        if (!live) return "safe";
        if (i.liquidatable) return "below";
        if (!i.active) return "idle";
        return cut.has(i.slot.index) ? "below" : "safe";
    }
  };

  const ordered = [...survivors, ...kept, ...cutNow, ...liquidatable, ...out];
  // The line goes above the first row that is going out, if anyone is being kept above it.
  const lineAt = kept.length > 0 && cutNow.length + liquidatable.length > 0 ? survivors.length + kept.length : -1;
  return ordered.map((i, index) => ({
    slot: i.slot.index,
    bib: String(i.slot.index + 1).padStart(3, "0"),
    owner: i.slot.owner,
    rank: index + 1,
    chips: Number(i.equity) / 1e6,
    equity: i.equity,
    changePct: (Number(i.equity - START_CHIPS_E6) / Number(START_CHIPS_E6)) * 100,
    stageVolume: Number(i.slot.stageNotional) / 1e6,
    active: i.active,
    status: statusOf(i),
    wouldCut: live && i.slot.status === "ALIVE" && (i.liquidatable || cut.has(i.slot.index)),
    liquidatable: i.liquidatable,
    cutBefore: index === lineAt,
  }));
}

/** The index in `rankSlots(league, marks)` of the row the cut line goes above, or -1 when there is no line. */
export function cutLineIndex(league: LeagueView, marks: Marks): number {
  return rankSlots(league, marks).findIndex((row) => row.cutBefore);
}
