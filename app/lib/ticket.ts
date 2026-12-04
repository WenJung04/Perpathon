// The trade ticket's maths: the amount a runner types, the size it becomes, and the preview of the trade. Pure.
import type { LeagueView, Market, SlotView } from "@perpathon/client";
import {
  ACTIVE_STAGE_NOTIONAL_E6,
  applyTrade,
  equityOf,
  leverageAfter,
  liquidationPrice,
  marginOk,
  notionalOf,
  type Marks,
} from "@/lib/race";

const E6 = 1_000_000n;

/** The smallest trade, in chips of notional (the program's `MIN_TRADE_NOTIONAL_E6`). */
export const MIN_TRADE_CHIPS = 100;
const MAX_DIGITS = 13;

export type ParsedChips = { ok: true; chips: number } | { ok: false; message: string | null };

/**
 * Reads the amount field: whole chips, with or without thousands separators. `message` is `null` for an empty field
 * (nothing wrong yet), else the sentence to show beside it.
 */
export function parseChips(raw: string): ParsedChips {
  const text = raw.trim();
  if (text === "") return { ok: false, message: null };
  if (!/^(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)$/.test(text)) return { ok: false, message: "Use whole chips, like 1,000" };
  const digits = text.replace(/,/g, "");
  if (digits.length > MAX_DIGITS) return { ok: false, message: "That amount is too large" };
  const chips = Number(digits);
  if (chips < MIN_TRADE_CHIPS) return { ok: false, message: `The minimum trade is ${MIN_TRADE_CHIPS} chips` };
  return { ok: true, chips };
}

/**
 * The base size (e6 units) that is worth `chips` of notional at `markE6`, rounded up so the notional never falls under
 * what was asked (the program refuses a trade under 100 chips, and truncating could land just below it).
 */
export function chipsToSize(chips: number, markE6: bigint): bigint {
  return (BigInt(chips) * E6 * E6 + markE6 - 1n) / markE6;
}

export type TradePreview = {
  /** The size the trade would send at the preview marks, negative for a short. */
  sizeDelta: bigint;
  /** Notional over equity after the trade (`Infinity` when equity is not positive). */
  leverage: number;
  /** USD per unit at which the position would be liquidated, or `null` when it cannot be reached. */
  liquidationPrice: number | null;
  /** The taker fee, in chips. */
  fee: number;
  /** Notional of the trade, in chips. */
  traded: number;
  /** Why the program would refuse it (leverage), else `null`. */
  error: string | null;
  /** The runner already counts as active this stage. */
  activeNow: boolean;
  /** Stage volume after the trade, in chips. */
  stageAfter: number;
  /** The runner counts as active once this trade fills. */
  activeAfter: boolean;
};

/** What a trade of `chips` of notional in `market` would do to `slot`, at `marks`, under the league's margin rules. */
export function previewTrade(args: {
  slot: Pick<SlotView, "cash" | "positions" | "stageNotional">;
  league: Pick<LeagueView, "maxLeverage" | "maintBps">;
  marks: Marks;
  market: Market;
  side: "long" | "short";
  chips: number;
}): TradePreview {
  const { slot, league, marks, market, side, chips } = args;
  const size = chipsToSize(chips, marks[market]);
  const trade = { market, sizeDelta: side === "long" ? size : -size };
  const after = applyTrade(slot, trade, marks);
  const postEquity = equityOf(after, marks);
  const postNotional = notionalOf(after, marks);
  const allowed = marginOk(postEquity, postNotional, notionalOf(slot, marks), league.maxLeverage);
  const stageAfterE6 = slot.stageNotional + after.traded;
  return {
    sizeDelta: trade.sizeDelta,
    leverage: leverageAfter(slot, trade, marks),
    liquidationPrice: liquidationPrice(after, market, marks, league.maintBps),
    fee: Number(after.fee) / 1e6,
    traded: Number(after.traded) / 1e6,
    error: allowed ? null : postEquity <= 0n ? "Not enough chips for that trade" : `That would take you above ${league.maxLeverage}x leverage`,
    activeNow: slot.stageNotional >= ACTIVE_STAGE_NOTIONAL_E6,
    stageAfter: Number(stageAfterE6) / 1e6,
    activeAfter: stageAfterE6 >= ACTIVE_STAGE_NOTIONAL_E6,
  };
}
