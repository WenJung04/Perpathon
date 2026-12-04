// The parameters of a new race. The presets and defaults are the plan's; every value sits inside what
// `create_league` accepts (programs/perpathon/src/instructions/create_league.rs and constants.rs), so the
// dialog never builds an instruction the program rejects.
import type { CreateLeagueParams } from "@perpathon/client";

export type PresetId = "sprint" | "marathon";

export const PRESETS = {
  sprint: { id: "sprint", label: "Sprint", checkpointIntervalSecs: 600, numCheckpoints: 4, blurb: "4 checkpoints, one every 10 minutes" },
  marathon: { id: "marathon", label: "Marathon", checkpointIntervalSecs: 86_400, numCheckpoints: 4, blurb: "4 checkpoints, one every 24 hours" },
} as const;

/**
 * The rest is fixed. Maintenance is 250 bps (ruling R35): at 500 bps a 19x position is liquidated by a
 * 0.28% move, at 250 bps by about 2.8%. 250 x 20x = 5,000, inside the program's 10,000 cap.
 */
export const RACE_DEFAULTS = {
  buyIn: 10_000_000n, // 10 mUSDC
  cutBps: 2500,
  maxLeverage: 20,
  maintBps: 250,
  creatorFeeBps: 500,
  /** SOL for the survival markets' accounts and fees: 0.32 SOL to the market authority. */
  marketBudgetLamports: 320_000_000n,
} as const;

/**
 * What the creator needs in SOL: the market budget, the league account's rent (7,328 bytes, 0.0519 SOL), the vault's
 * (0.0020 SOL) and fees, rounded up. A wallet below this would fail at the simulation.
 */
export const CREATE_RACE_LAMPORTS = 375_000_000;

/** Registration must be open for a little while: a wallet approval takes seconds, and the chain clock is read to about a second. */
export const MIN_START_MINUTES = 2;
/** The program allows 30 days; a week is plenty for a hackathon league. */
export const MAX_START_MINUTES = 7 * 24 * 60;

export const START_ERRORS = {
  empty: "Enter how many minutes until the race starts",
  notWhole: "Use a whole number of minutes",
  tooSoon: `Start at least ${MIN_START_MINUTES} minutes from now, so runners have time to join`,
  tooLate: "Start within 7 days (10,080 minutes)",
} as const;

export type StartMinutes = { ok: true; minutes: number } | { ok: false; error: string };

/** Reads the "start in N minutes" field: a whole number from 2 to 10,080. */
export function parseStartMinutes(raw: string): StartMinutes {
  const text = raw.trim();
  if (text === "") return { ok: false, error: START_ERRORS.empty };
  if (!/^[0-9]+$/.test(text)) return { ok: false, error: START_ERRORS.notWhole };
  const value = BigInt(text);
  if (value < BigInt(MIN_START_MINUTES)) return { ok: false, error: START_ERRORS.tooSoon };
  if (value > BigInt(MAX_START_MINUTES)) return { ok: false, error: START_ERRORS.tooLate };
  return { ok: true, minutes: Number(value) };
}

/** A random u64 from `crypto.getRandomValues` (part of the league's address, so two races of one creator never collide). */
export function randomLeagueId(): bigint {
  const words = new Uint32Array(2);
  crypto.getRandomValues(words);
  return (BigInt(words[1]!) << 32n) | BigInt(words[0]!);
}

/** The `create_league` parameters; `nowSecs` is the chain clock's seconds. */
export function buildCreateParams(args: { preset: PresetId; startMinutes: number; nowSecs: number; leagueId: bigint }): CreateLeagueParams {
  const preset = PRESETS[args.preset];
  return {
    leagueId: args.leagueId,
    buyIn: RACE_DEFAULTS.buyIn,
    startTs: args.nowSecs + args.startMinutes * 60,
    checkpointInterval: preset.checkpointIntervalSecs,
    numCheckpoints: preset.numCheckpoints,
    cutBps: RACE_DEFAULTS.cutBps,
    maxLeverage: RACE_DEFAULTS.maxLeverage,
    maintBps: RACE_DEFAULTS.maintBps,
    creatorFeeBps: RACE_DEFAULTS.creatorFeeBps,
    marketBudgetLamports: RACE_DEFAULTS.marketBudgetLamports,
  };
}
