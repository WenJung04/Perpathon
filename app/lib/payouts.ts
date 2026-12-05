// What a finished race pays, as the program computes it (math.rs `creator_fee`, `distributable`, `payout`, `equal_share`
// and claim.rs `amount_owed`). All amounts are mUSDC base units (6 decimals). Pure: no React, no network.
import type { LeagueView, SlotView } from "@perpathon/client";

const BPS = 10_000n;

/** The creator's cut of the pot: `pot * fee_bps / 10_000`, floored and never above the pot. */
export function creatorFee(pot: bigint, feeBps: number): bigint {
  const fee = (pot * BigInt(feeBps)) / BPS;
  return fee > pot ? pot : fee;
}

/** What the runners share: the pot net of the creator fee. */
export function distributable(pot: bigint, feeBps: number): bigint {
  return pot - creatorFee(pot, feeBps);
}

/** A survivor's share: `distributable * final_equity / total_final_equity`, floored; 0 when nobody has final equity. */
export function payoutOf(pool: bigint, finalEquity: bigint, totalFinalEquity: bigint): bigint {
  if (totalFinalEquity === 0n) return 0n;
  const share = (pool * finalEquity) / totalFinalEquity;
  return share > pool ? pool : share;
}

/** One runner's equal share, floored: the payout when nobody survived. 0 for an empty league. */
export function equalShare(pool: bigint, playerCount: number): bigint {
  return playerCount === 0 ? 0n : pool / BigInt(playerCount);
}

/** Nobody has final equity, so the program pays every runner who joined an equal share (decision R18). */
export function nobodySurvived(league: Pick<LeagueView, "totalFinalEquity">): boolean {
  return league.totalFinalEquity === 0n;
}

/**
 * What a finished league owes `slot`, ignoring whether it was claimed already (the program checks that first).
 * Zero for a race that is not FINISHED and for a runner who is out.
 */
export function owedTo(league: LeagueView, slot: SlotView): bigint {
  if (league.status !== "FINISHED") return 0n;
  const pool = distributable(league.pot, league.creatorFeeBps);
  if (nobodySurvived(league)) return equalShare(pool, league.playerCount);
  if (slot.status !== "SURVIVOR") return 0n;
  return payoutOf(pool, slot.finalEquity, league.totalFinalEquity);
}

export type SurvivorPayout = { slot: SlotView; amount: bigint };

/** The survivors and what each is owed, the biggest final chips first (ties: the earlier joiner first). */
export function survivorPayouts(league: LeagueView): SurvivorPayout[] {
  return league.players
    .filter((p) => p.status === "SURVIVOR")
    .sort((a, b) => (a.finalEquity === b.finalEquity ? a.index - b.index : a.finalEquity > b.finalEquity ? -1 : 1))
    .map((slot) => ({ slot, amount: owedTo(league, slot) }));
}
