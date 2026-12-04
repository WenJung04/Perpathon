// The places on the league page where Task 6b plugs in its parts. Task 6a renders them when they are set and renders
// nothing when they are not, so the page is whole without them.
//
// To plug in (Task 6b): build `SurvivalMarkets` and `FinishPanel` as components taking the props below, then set them in
// `RACE_SLOTS`. `RaceView` places `markets` under the trade column (registration, live and finished races) and `finish`
// at the top of that column (finished races only). Both are given the same `RaceContext`.
import type { LeagueView, SlotView } from "@perpathon/client";
import type { PublicKey } from "@solana/web3.js";
import type { ComponentType } from "react";
import type { ChainClock } from "@/lib/hooks/useChainClock";
import type { Funds } from "@/lib/hooks/useFunds";
import type { Marks, RankedRow } from "@/lib/race";

/** Everything a part of the race page may need, so a slot component needs no hooks of its own for the race itself. */
export type RaceContext = {
  /** The league account. */
  address: PublicKey;
  league: LeagueView;
  /** `rankSlots(league, marks)`: the program's order, with the cut line and the liquidatable runners. */
  rows: RankedRow[];
  /** Latest marks (e6 USD); `null` before the first price (never null for a finished race: its runners are flat). */
  marks: Marks | null;
  /** Chain time, whole seconds, at this render. Use this (or `clock`), never `Date.now()`. */
  nowSecs: number;
  /** The chain clock, for `sendPriced({ clock })` and deadlines. */
  clock: ChainClock;
  /** The connected wallet's mUSDC and SOL. */
  funds: Funds;
  /** The connected wallet's slot in this league, `null` when it is not a runner (or no wallet). */
  me: SlotView | null;
  /** Call after a transaction landed: the page reads the league again at once. */
  onChanged: () => void;
};

/** Props of the survival-markets part (the "Bet on who survives" card): registration, live and finished. */
export type MarketsSlotProps = RaceContext;
/** Props of the finish part (payouts, claim, creator fee, sweep): rendered for a FINISHED league only. */
export type FinishSlotProps = RaceContext;

export type RaceSlots = {
  markets?: ComponentType<MarketsSlotProps>;
  finish?: ComponentType<FinishSlotProps>;
};

/** Task 6b: `{ markets: SurvivalMarkets, finish: FinishPanel }`. */
export const RACE_SLOTS: RaceSlots = {};
