// What the league page says about a race: copy, number formats and the course line. Pure: no React, no network.
// Time comes in as chain seconds (`useChainClock().nowSecs()`), never `Date.now()`.
import type { LeagueView } from "@perpathon/client";
import { formatCountdown } from "@/lib/races";

/** When the next checkpoint can be run: one interval after the stage started (the program's `next_checkpoint_ts`). */
export function nextCheckpointTs(league: Pick<LeagueView, "stageStartTs" | "checkpointInterval">): number {
  return league.stageStartTs + league.checkpointInterval;
}

/** The checkpoint the race is heading for, from 1 (it stays on the last one once the race is over). */
export function checkpointNumber(league: Pick<LeagueView, "checkpointsDone" | "numCheckpoints">): number {
  return Math.min(league.checkpointsDone + 1, league.numCheckpoints);
}

/** "10-minute", "24-hour", "3-day": the stage length as an adjective ("Ten-minute stages" in the mockup). */
export function stageLength(secs: number): string {
  if (secs % 3600 === 0 && secs <= 172_800) return `${secs / 3600}-hour`;
  if (secs % 86_400 === 0) return `${secs / 86_400}-day`;
  if (secs % 60 === 0) return `${secs / 60}-minute`;
  return `${secs}-second`;
}

/** The share of runners that goes at each checkpoint: "quarter", "half", or a percentage. */
export function cutShare(cutBps: number): string {
  if (cutBps === 2500) return "quarter";
  if (cutBps === 5000) return "half";
  return `${cutBps / 100}%`;
}

/** "6 minutes 42 seconds": a duration as a screen reader should say it (never negative). */
export function spokenDuration(secs: number): string {
  const total = Math.max(0, Math.floor(secs));
  const parts: [number, string][] = [
    [Math.floor(total / 86_400), "day"],
    [Math.floor((total % 86_400) / 3600), "hour"],
    [Math.floor((total % 3600) / 60), "minute"],
    [total % 60, "second"],
  ];
  const said = parts.filter(([n]) => n > 0).map(([n, unit]) => `${n} ${unit}${n === 1 ? "" : "s"}`);
  return said.length > 0 ? said.join(" ") : "0 seconds";
}

/** `10,915` (or `1.90` with `digits` 2): whole chips with thousands separators. */
export function formatChips(n: number, digits = 0): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** `$142.38` under a thousand, `$98,410` above. */
export function formatPrice(usd: number): string {
  return `$${formatChips(usd, Math.abs(usd) >= 1000 ? 0 : 2)}`;
}

/** `+36.6` or `−7.9` (a real minus sign, as the mockup has); plain `0.0` when it rounds to nothing. */
export function signed(n: number, digits = 1): string {
  const text = formatChips(Math.abs(n), digits);
  if (Number(text.replace(/,/g, "")) === 0) return text;
  return `${n > 0 ? "+" : "−"}${text}`;
}

/** A position size in base units: up to four decimals, no trailing zeros (`14.2`, `0.02`). */
export function formatSize(units: number): string {
  return units.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

const isOut = (status: string) => status === "CUT" || status === "LIQUIDATED";

/** Runners still in the race after checkpoint `checkpoint` (from 1) had run: those not cut or liquidated before it. */
export function runnersLeftAfter(league: Pick<LeagueView, "players" | "playerCount">, checkpoint: number): number {
  return league.playerCount - league.players.filter((p) => isOut(p.status) && p.outAtCheckpoint < checkpoint).length;
}

export type CourseStop = {
  name: string;
  note: string;
  /** `passed`, `current` (the next one to come, or the start while registering), or `upcoming`. */
  state: "passed" | "current" | "upcoming";
};

/** The stops of the course line: the start, each checkpoint (the last is the finish) and what to say under them. */
export function courseStops(league: LeagueView, nowSecs: number): CourseStop[] {
  const n = league.numCheckpoints;
  const finished = league.status === "FINISHED";
  const live = league.status === "LIVE";
  const done = finished ? n : live ? league.checkpointsDone : 0;
  const survivors = league.players.filter((p) => p.status === "SURVIVOR").length;
  const deadline = nextCheckpointTs(league);

  const stops: CourseStop[] = [
    league.status === "REGISTRATION"
      ? { name: "Start", note: `${league.playerCount} joined`, state: "current" }
      : { name: "Start", note: `${league.playerCount} runners`, state: "passed" },
  ];
  for (let k = 1; k <= n; k++) {
    const last = k === n;
    const name = last ? "Finish" : `Checkpoint ${k}`;
    if (k <= done) {
      stops.push({ name, state: "passed", note: last ? `${survivors} ${survivors === 1 ? "survivor" : "survivors"}` : `${runnersLeftAfter(league, k)} left` });
    } else if (live && k === done + 1) {
      stops.push({ name, state: "current", note: nowSecs >= deadline ? "due now" : `in ${formatCountdown(deadline - nowSecs)}` });
    } else {
      stops.push({ name, state: "upcoming", note: last ? "Pot splits" : `Bottom ${cutShare(league.cutBps)} out` });
    }
  }
  return stops;
}

/** How far along the track the race is, 0 to 1: whole checkpoints done plus the elapsed share of the current stage. */
export function courseProgress(league: LeagueView, nowSecs: number): number {
  const n = league.numCheckpoints;
  if (league.status === "FINISHED") return 1;
  if (league.status !== "LIVE") return 0;
  if (league.checkpointsDone >= n) return 1;
  const elapsed = Math.min(1, Math.max(0, (nowSecs - league.stageStartTs) / league.checkpointInterval));
  return (league.checkpointsDone + elapsed) / n;
}
