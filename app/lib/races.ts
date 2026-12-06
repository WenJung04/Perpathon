// What the lobby (and later the league page) shows about a race, derived from a `LeagueView`.
// Pure: no React, no network. Time always comes in as `nowSecs`, the chain clock's seconds
// (`useChainClock().nowSecs()`), never `Date.now()`: the program decides on its own clock.
import type { LeagueView } from "@perpathon/client";
import type { PublicKey } from "@solana/web3.js";

/** Player slots in a league (the program's `MAX_PLAYERS`). */
export const MAX_PLAYERS = 48;
/** Runners that can get a survival market (the program's `MAX_FEATURED`). */
export const MAX_FEATURED = 8;

export type LeagueEntry = { address: PublicKey; league: LeagueView };

/** A race with a stage interval of an hour or less is a Sprint; a longer one a Marathon (the presets are 10 minutes and 24 hours). */
export function raceKind(league: Pick<LeagueView, "checkpointInterval">): "Sprint" | "Marathon" {
  return league.checkpointInterval <= 3600 ? "Sprint" : "Marathon";
}

/** A leagues has no name on chain: its number is the last four digits of its random id (stable, short, mostly unique). */
export function raceBib(league: Pick<LeagueView, "leagueId">): string {
  return String(league.leagueId % 10_000n).padStart(4, "0");
}

/** "Sprint 0013": the kind and the number. */
export function raceName(league: Pick<LeagueView, "checkpointInterval" | "leagueId">): string {
  return `${raceKind(league)} ${raceBib(league)}`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `08:12` under an hour, `1:02:03` under a day, `2d 04:05:06` beyond. Never negative. */
export function formatCountdown(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const days = Math.floor(s / 86_400);
  const hours = Math.floor((s % 86_400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const seconds = s % 60;
  if (days > 0) return `${days}d ${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  return `${pad(minutes)}:${pad(seconds)}`;
}

/** The unit for "every ...": `minute`, `10 minutes`, `hour`, `day`, `2 days`; whole seconds when it is none of those. */
export function formatInterval(secs: number): string {
  const unit = (size: number, name: string) => {
    const n = secs / size;
    return n === 1 ? name : `${n} ${name}s`;
  };
  if (secs % 86_400 === 0) return unit(86_400, "day");
  if (secs % 3600 === 0) return unit(3600, "hour");
  if (secs % 60 === 0) return unit(60, "minute");
  return secs === 1 ? "second" : `${secs} seconds`;
}

export type RaceStage = "live" | "starting" | "finished" | "cancelled";

export type RaceStatus = {
  stage: RaceStage;
  /** The program would accept `join_league` now: registration, before `start_ts` on the chain clock, and a slot free. */
  joinable: boolean;
  /** Seconds to `start_ts` while the league is in registration (0 once it has passed), else `null`. */
  secsToStart: number | null;
  /** The status text of the races table. */
  label: string;
};

/** The status of a race at chain time `nowSecs`. */
export function raceStatus(league: LeagueView, nowSecs: number): RaceStatus {
  switch (league.status) {
    case "REGISTRATION": {
      const secsToStart = Math.max(0, league.startTs - nowSecs);
      const open = nowSecs < league.startTs;
      return {
        stage: "starting",
        joinable: open && league.playerCount < MAX_PLAYERS,
        secsToStart,
        label: open ? `Starts in ${formatCountdown(secsToStart)}` : "Starting now",
      };
    }
    case "LIVE": {
      const next = Math.min(league.checkpointsDone + 1, league.numCheckpoints);
      return { stage: "live", joinable: false, secsToStart: null, label: `Live, checkpoint ${next} of ${league.numCheckpoints}` };
    }
    case "FINISHED":
      return { stage: "finished", joinable: false, secsToStart: null, label: "Finished" };
    case "CANCELLED":
      return { stage: "cancelled", joinable: false, secsToStart: null, label: "Cancelled" };
  }
}

const STAGE_ORDER: Record<RaceStage, number> = { live: 0, starting: 1, finished: 2, cancelled: 3 };

/** Live races first (latest start first), then the ones about to start (soonest first), then finished, then cancelled (latest first). */
export function sortRaces(entries: readonly LeagueEntry[], nowSecs: number): LeagueEntry[] {
  const stage = (e: LeagueEntry) => STAGE_ORDER[raceStatus(e.league, nowSecs).stage];
  return [...entries].sort((a, b) => {
    const byStage = stage(a) - stage(b);
    if (byStage !== 0) return byStage;
    const ascending = a.league.status === "REGISTRATION";
    const byStart = ascending ? a.league.startTs - b.league.startTs : b.league.startTs - a.league.startTs;
    return byStart !== 0 ? byStart : a.address.toBase58().localeCompare(b.address.toBase58());
  });
}

/** The open race that starts first, or `null` when none can be joined. */
export function pickNextRace(entries: readonly LeagueEntry[], nowSecs: number): LeagueEntry | null {
  const open = entries.filter((e) => raceStatus(e.league, nowSecs).joinable);
  return sortRaces(open, nowSecs)[0] ?? null;
}

export type Spotlight = { kind: "live" | "finished"; entry: LeagueEntry };

/**
 * What the lobby hero shows when no race can be joined: the live race that started last, else the finished race with the
 * biggest pot (the latest finished race is often a three-runner test), else `null`.
 */
export function pickSpotlight(entries: readonly LeagueEntry[], nowSecs: number): Spotlight | null {
  const live = sortRaces(entries, nowSecs).find((e) => raceStatus(e.league, nowSecs).stage === "live");
  if (live) return { kind: "live", entry: live };
  const finished = entries
    .filter((e) => e.league.status === "FINISHED")
    .sort((a, b) => {
      if (a.league.pot !== b.league.pot) return a.league.pot > b.league.pot ? -1 : 1;
      return b.league.startTs - a.league.startTs;
    });
  return finished[0] ? { kind: "finished", entry: finished[0] } : null;
}

/** The best survivor's final stack in whole chips (`finalEquity` is e6), or `null` when nobody survived. */
export function topStackChips(league: LeagueView): number | null {
  const stacks = league.players.filter((p) => p.status === "SURVIVOR").map((p) => p.finalEquity);
  if (stacks.length === 0) return null;
  return Number(stacks.reduce((a, b) => (b > a ? b : a)) / 1_000_000n);
}

/** The runners column: who is in, left, or survived. */
export function runnersLabel(league: LeagueView): string {
  const count = (status: string) => league.players.filter((p) => p.status === status).length;
  switch (league.status) {
    case "LIVE":
      return `${count("ALIVE")} of ${league.playerCount} left`;
    case "FINISHED": {
      const survivors = count("SURVIVOR");
      return `${survivors} ${survivors === 1 ? "survivor" : "survivors"} of ${league.playerCount}`;
    }
    default:
      return `${league.playerCount} joined`;
  }
}

/** Whether `wallet` holds one of the league's slots. */
export function hasJoined(league: LeagueView, wallet: PublicKey | null | undefined): boolean {
  return !!wallet && league.players.some((p) => p.owner.equals(wallet));
}
