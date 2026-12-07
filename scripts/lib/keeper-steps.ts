// The keeper's brain: what to do next for a league, as a pure function of what the chain holds. No network, no
// clock, no randomness and no keys in here, so every state of a league can be tested without a transaction
// (`scripts/test/keeper-steps.test.ts`); `scripts/keeper.ts` does the reading, the sending and the logging.
//
// The same rules as the website (app/components/league/CrankBar, SurvivalMarkets, FinishPanel), which are the
// program's: see programs/perpathon/src/instructions/*.rs.
import {
  claimCreatorFeeIx,
  claimLpResidualsIx,
  claimWinningsIx,
  computeLimitIx,
  createSpectatorMarketIx,
  depositLiquidityIx,
  ensureAtaIx,
  formatUsdc,
  leaguePda,
  liquidateIxs,
  marketAuthorityPda,
  perpathonError,
  PM_AMM_CU_LIMIT,
  PM_AMM_PROTOCOL_DAO,
  pmAmmError,
  pmAmmMarketAccounts,
  resolveSpectatorMarketIx,
  runCheckpointIxs,
  startLeagueIx,
  sweepIx,
  type LeagueView,
  type ProUpdate,
} from "@perpathon/client";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { creatorFee } from "../../app/lib/payouts.ts";
import { equityOf, isLiquidatable, notionalOf, type Marks } from "../../app/lib/race.ts";

export type { Marks };

// ---------------------------------------------------------------------------
// Limits

/** Slots 0..7 can have a spectator market (constants.rs `MAX_FEATURED`). */
export const MAX_FEATURED = 8;
/** The liquidity the keeper puts into each market it makes: 50 mUSDC. */
export const MARKET_DEPOSIT = 50_000_000n;
/** A market must end more than this long from now (pm-AMM's minimum duration, `PM_AMM_MIN_DURATION_SECS`). */
export const MARKET_MIN_LEAD_SECS = 300;
/** At most this many markets are created for one league in one pass. */
export const MAX_MARKET_CREATES_PER_PASS = 8;
/** At most this many liquidations are sent for one league in one pass (each needs its own fresh price). */
export const MAX_LIQUIDATIONS_PER_PASS = 8;
/** Below this the keeper wallet spends nothing on markets: about 0.02 SOL covers the fees of the rest of a race. */
export const MIN_KEEPER_LAMPORTS = 20_000_000n;
/** What one market costs the league's SOL budget (the market authority pays its rent): measured at about 0.027 SOL. */
export const MARKET_RENT_LAMPORTS = 30_000_000n;
/** A priced crank fetches a fresh price and tries again at most this many times when the price is refused. */
export const PRICED_RETRIES = 3;

// ---------------------------------------------------------------------------
// What the plan is made of

/** What a pm-AMM market holds that the plan needs; null in `LeagueFacts.markets` when it cannot be read. */
export type MarketFacts = {
  /** pm-AMM's id of the market (its PDA derives from it); needed to put liquidity in and to settle it. */
  marketId: bigint;
  /** Unix seconds: when the market closes and can be settled. */
  endTs: number;
  resolved: boolean;
  /** Someone has put liquidity in (`total_lp_shares > 0`). */
  seeded: boolean;
  /** pm-AMM's `winning_side` once the market is settled: 1 YES, 2 NO (0 or missing before). */
  winningSide?: number;
  /**
   * What is left of the keeper's seed in this market once it has settled. `residualYes` and `residualNo` are the tokens
   * its liquidity position has accrued and not claimed yet (see `lpResiduals`; pm-AMM refuses a withdrawal after
   * settlement, so claiming them is the only way out); `yes` and `no` are what its wallet holds already. Missing = not read.
   */
  stake?: { residualYes: bigint; residualNo: bigint; yes: bigint; no: bigint };
};

/** What the plan needs of the chain besides the league account itself. */
export type LeagueFacts = {
  /** The pm-AMM market of each slot that has one (key = slot). `null` = could not be read; missing = not read. */
  markets: Record<number, MarketFacts | null | undefined>;
  /** The market authority's and the pm-AMM DAO's mUSDC accounts exist. */
  authorityAta: boolean;
  daoAta: boolean;
  /** What the market authority PDA holds: lamports, and mUSDC (swap fees) in its token account. */
  authorityLamports: bigint;
  authorityFees: bigint;
  /** The keeper wallet's mUSDC (base units) and SOL (lamports). */
  keeperUsdc: bigint;
  keeperLamports: bigint;
};

export type PlanContext = { keeper: PublicKey; facts: LeagueFacts };

/** One transaction's worth of work. `league` is the league's address. */
export type Action =
  /** Create the mUSDC accounts that swaps need: the market authority's and the pm-AMM DAO's. */
  | { kind: "ensure_atas"; league: PublicKey; owners: PublicKey[] }
  | { kind: "create_market"; league: PublicKey; slot: number; initialPriceBps: number }
  /** First liquidity of a market (`amount` mUSDC from the keeper wallet). */
  | { kind: "seed_market"; league: PublicKey; slot: number; marketId: bigint; amount: bigint }
  | { kind: "start_league"; league: PublicKey }
  | { kind: "liquidate"; league: PublicKey; slot: number }
  /** `notBeforeUs`: the price must be stamped at or after the checkpoint's deadline (microseconds). */
  | { kind: "run_checkpoint"; league: PublicKey; notBeforeUs: bigint }
  | { kind: "resolve_market"; league: PublicKey; slot: number; marketId: bigint }
  /** A market has settled: the keeper claims what its liquidity position accrued (`amount` tokens of the winning side). */
  | { kind: "claim_lp_residuals"; league: PublicKey; slot: number; marketId: bigint; amount: bigint }
  /** Then the tokens of the side that won are turned into mUSDC, one for one: what is left of the seed is back in the wallet. */
  | { kind: "redeem_seed"; league: PublicKey; slot: number; marketId: bigint; amount: bigint }
  | { kind: "claim_creator_fee"; league: PublicKey; amount: bigint }
  | { kind: "sweep"; league: PublicKey; hasSource: boolean };

export type Plan = {
  /** In the order they must be sent. */
  actions: Action[];
  /** Why something was not planned, for the log. */
  notes: string[];
  /** Nothing is left to do for this league, ever: it is over, settled, and the keeper's part is paid out. */
  done: boolean;
};

// ---------------------------------------------------------------------------
// Planning

/**
 * What the keeper does next for `league`, given the chain time `now` (Unix seconds), the latest `marks` (null when
 * no price could be fetched) and what the chain holds around the league.
 *
 * Every action is guarded by the state it changes, so planning again after one took effect does not repeat it, and
 * an action that was already done by somebody else (another cranker, the creator on the website) is not planned.
 * Cranks that anyone may send (start, liquidate, checkpoint, settle) are planned for any league; what only the
 * creator may do (create and fund markets, claim the fee, sweep) only when `context.keeper` is the creator.
 */
export function plan(league: LeagueView, now: number, marks: Marks | null, context: PlanContext): Plan {
  const address = leaguePda(league.creator, league.leagueId);
  const { keeper, facts } = context;
  const isCreator = keeper.equals(league.creator);
  const actions: Action[] = [];
  const notes: string[] = [];
  let blocked = false;

  if (!isCreator) notes.push("the keeper is not the creator of this league: market, fee and sweep steps are skipped");

  if (league.status === "REGISTRATION") {
    // The league starts at its start time; markets can still be made before that (never once the start is due).
    if (now >= league.startTs) actions.push({ kind: "start_league", league: address });
    if (isCreator) actions.push(...planMarkets(league, address, now, facts, now < league.startTs, notes));
  } else if (league.status === "LIVE") {
    const deadline = league.stageStartTs + league.checkpointInterval;
    if (now >= deadline) {
      // The checkpoint liquidates whoever is below maintenance itself, so there are no separate liquidations.
      actions.push({ kind: "run_checkpoint", league: address, notBeforeUs: BigInt(deadline) * 1_000_000n });
    } else if (marks) {
      for (const player of league.players) {
        if (actions.length >= MAX_LIQUIDATIONS_PER_PASS) break;
        if (player.status !== "ALIVE") continue;
        if (isLiquidatable(equityOf(player, marks), notionalOf(player, marks), league.maintBps)) {
          actions.push({ kind: "liquidate", league: address, slot: player.index });
        }
      }
    } else if (needsMarks(league, now)) {
      notes.push("no prices yet: liquidations are skipped this pass");
    }
    if (isCreator) actions.push(...planMarkets(league, address, now, facts, false, notes));
  } else {
    // FINISHED or CANCELLED: settle the markets, then the creator's fee, then the sweep.
    const settled = planSettlement(league, address, now, facts, isCreator, notes);
    actions.push(...settled.actions);
    blocked = settled.blocked;
  }

  const over = league.status === "FINISHED" || league.status === "CANCELLED";
  return { actions, notes, done: over && actions.length === 0 && !blocked };
}

/** `plan(...).actions`. */
export function planActions(league: LeagueView, now: number, marks: Marks | null, context: PlanContext): Action[] {
  return plan(league, now, marks, context).actions;
}

/** Whether the plan can use prices: a live league between checkpoints with a runner holding a position. */
export function needsMarks(league: LeagueView, now: number): boolean {
  if (league.status !== "LIVE" || now >= league.stageStartTs + league.checkpointInterval) return false;
  return league.players.some(
    (p) => p.status === "ALIVE" && (p.positions.SOL.size !== 0n || p.positions.BTC.size !== 0n || p.positions.ETH.size !== 0n),
  );
}

/** The chance that a runner survives every cut by luck alone, in bps, kept within 10% to 90%: what a new market opens at. */
export function initialPriceBps(league: Pick<LeagueView, "cutBps" | "numCheckpoints">): number {
  const survive = Math.pow(1 - league.cutBps / 10_000, league.numCheckpoints);
  return Math.min(9_000, Math.max(1_000, Math.round(survive * 10_000)));
}

/**
 * The creator's market work for a league in REGISTRATION or LIVE, in order: the mUSDC accounts that swaps need,
 * liquidity for the markets that have none, and (`allowCreate`, in registration before the start) a market for each of
 * the first 8 joiners that has none. Every market costs 50 mUSDC of liquidity, so no more are made than the keeper
 * wallet can fund, and nothing is spent when the wallet is nearly out of SOL.
 */
function planMarkets(
  league: LeagueView,
  address: PublicKey,
  now: number,
  facts: LeagueFacts,
  allowCreate: boolean,
  notes: string[],
): Action[] {
  const featured = league.players.slice(0, MAX_FEATURED);
  const nominalEnd = league.startTs + league.numCheckpoints * league.checkpointInterval;

  const toSeed: { slot: number; marketId: bigint }[] = [];
  const toCreate: number[] = [];
  let live = false; // a market exists that bets can still go into
  let tooLate = false;
  for (const player of featured) {
    if (player.spectatorMarket !== null) {
      const market = facts.markets[player.index];
      if (market === null) notes.push(`the market of slot ${player.index} cannot be read right now`);
      if (!market || market.resolved || market.endTs <= now) continue;
      live = true;
      if (!market.seeded) toSeed.push({ slot: player.index, marketId: market.marketId });
    } else if (allowCreate && player.status === "ALIVE" && toCreate.length < MAX_MARKET_CREATES_PER_PASS) {
      if (nominalEnd > now + MARKET_MIN_LEAD_SECS) toCreate.push(player.index);
      else tooLate = true;
    }
  }

  if (tooLate) notes.push(`no new markets: they would end less than ${MARKET_MIN_LEAD_SECS} s from now`);

  // Seeds come first (a market that exists but is empty cannot take a bet), then the new markets.
  let budget = Number(facts.keeperUsdc / MARKET_DEPOSIT);
  if (facts.keeperLamports < MIN_KEEPER_LAMPORTS) {
    if (toSeed.length + toCreate.length > 0) {
      notes.push(`the keeper wallet holds ${formatSol(facts.keeperLamports)} SOL, under the ${formatSol(MIN_KEEPER_LAMPORTS)} it needs to spend on markets`);
    }
    return [];
  }
  const actions: Action[] = [];
  let unfunded = 0;
  let noRent = 0;
  // The budget the host gave the league pays for the markets' accounts: when it runs out, a new market would only fail.
  let rentBudget = Number(facts.authorityLamports / MARKET_RENT_LAMPORTS);
  for (const { slot, marketId } of toSeed) {
    if (budget > 0) {
      actions.push({ kind: "seed_market", league: address, slot, marketId, amount: MARKET_DEPOSIT });
      budget -= 1;
    } else unfunded += 1;
  }
  for (const slot of toCreate) {
    if (rentBudget <= 0) noRent += 1;
    else if (budget > 0) {
      actions.push({ kind: "create_market", league: address, slot, initialPriceBps: initialPriceBps(league) });
      budget -= 1;
      rentBudget -= 1;
    } else unfunded += 1;
  }
  if (noRent > 0) {
    notes.push(`the league's market budget holds ${formatSol(facts.authorityLamports)} SOL, too little for ${noRent} more market(s) (about ${formatSol(MARKET_RENT_LAMPORTS)} SOL each)`);
  }
  if (unfunded > 0) {
    notes.push(`the keeper wallet holds ${formatUsdc(facts.keeperUsdc)} mUSDC: ${unfunded} market(s) wait for ${formatUsdc(MARKET_DEPOSIT)} mUSDC each`);
  }

  const missing = [
    ...(facts.authorityAta ? [] : [marketAuthorityPda(address)]),
    ...(facts.daoAta ? [] : [PM_AMM_PROTOCOL_DAO]),
  ];
  if (missing.length > 0 && (actions.length > 0 || live)) {
    actions.unshift({ kind: "ensure_atas", league: address, owners: missing });
  }
  return actions;
}

/**
 * After the race: settle every market that has ended (anyone may), then the creator takes their fee (FINISHED only)
 * and sweeps what the market authority holds. The sweep waits until no market is left to settle, because swap fees
 * still arrive until a market ends. `blocked`: a market is not settled and cannot be yet (not ended, or unreadable).
 */
function planSettlement(
  league: LeagueView,
  address: PublicKey,
  now: number,
  facts: LeagueFacts,
  isCreator: boolean,
  notes: string[],
): { actions: Action[]; blocked: boolean } {
  const actions: Action[] = [];
  let blocked = false;
  for (const player of league.players) {
    if (player.spectatorMarket === null) continue;
    const market = facts.markets[player.index];
    if (!market) {
      blocked = true;
      notes.push(`the market of slot ${player.index} cannot be read right now`);
    } else if (!market.resolved) {
      // pm-AMM settles a market only after its end time.
      if (now > market.endTs) actions.push({ kind: "resolve_market", league: address, slot: player.index, marketId: market.marketId });
      else blocked = true;
    }
  }
  if (!isCreator) return { actions, blocked };

  // What is left of the keeper's own seed comes back once a market has settled: its position's winning-side tokens are
  // claimed, then every winning token it holds is turned into mUSDC. (Tokens of the side that lost are worth nothing.)
  for (const player of league.players) {
    if (player.spectatorMarket === null) continue;
    const market = facts.markets[player.index];
    if (!market || !market.resolved || !market.stake || (market.winningSide !== 1 && market.winningSide !== 2)) continue;
    const yesWon = market.winningSide === 1;
    const owed = yesWon ? market.stake.residualYes : market.stake.residualNo;
    const held = yesWon ? market.stake.yes : market.stake.no;
    if (owed > 0n) actions.push({ kind: "claim_lp_residuals", league: address, slot: player.index, marketId: market.marketId, amount: owed });
    else if (held > 0n) actions.push({ kind: "redeem_seed", league: address, slot: player.index, marketId: market.marketId, amount: held });
  }

  if (league.status === "FINISHED" && !league.creatorFeeClaimed) {
    const amount = creatorFee(league.pot, league.creatorFeeBps);
    if (amount > 0n) actions.push({ kind: "claim_creator_fee", league: address, amount });
  }
  if (!blocked && (facts.authorityLamports > 0n || facts.authorityFees > 0n)) {
    actions.push({ kind: "sweep", league: address, hasSource: facts.authorityAta });
  }
  return { actions, blocked };
}

const formatSol = (lamports: bigint): string => (Number(lamports) / 1e9).toFixed(4);

// ---------------------------------------------------------------------------
// Names

const shortKey = (key: PublicKey): string => `${key.toBase58().slice(0, 4)}..${key.toBase58().slice(-4)}`;

/** Identifies an action across passes (cooldowns, logging): its kind, its league and its slot. */
export function actionKey(action: Action): string {
  const slot = "slot" in action ? action.slot : "";
  return `${action.kind}:${action.league.toBase58()}:${slot}`;
}

/** pm-AMM keeps its per-share running totals in 2^96 fixed point. */
const PER_SHARE_SHIFT = 96n;

/**
 * The YES and NO tokens a pm-AMM liquidity position can claim: the excess it already holds, plus what accrued per share
 * since it last synced (`shares * (market total - position checkpoint) / 2^96`). The position's own excess fields alone
 * understate it (on devnet 19.5 of 50 NO), so a market's seed would look claimed when it is not.
 */
export function lpResiduals(p: {
  shares: bigint;
  cumYes: bigint;
  cumNo: bigint;
  checkpointYes: bigint;
  checkpointNo: bigint;
  excessYes: bigint;
  excessNo: bigint;
}): { yes: bigint; no: bigint } {
  const accrued = (cum: bigint, checkpoint: bigint) => (cum > checkpoint ? (p.shares * (cum - checkpoint)) >> PER_SHARE_SHIFT : 0n);
  return { yes: p.excessYes + accrued(p.cumYes, p.checkpointYes), no: p.excessNo + accrued(p.cumNo, p.checkpointNo) };
}

/** A line for the log: the action's name and short public keys, never anything secret. */
export function describeAction(action: Action): string {
  const league = `league ${shortKey(action.league)}`;
  switch (action.kind) {
    case "ensure_atas":
      return `${action.kind} ${league} for ${action.owners.map(shortKey).join(", ")}`;
    case "create_market":
      return `${action.kind} ${league} slot ${action.slot} at ${action.initialPriceBps / 100}%`;
    case "seed_market":
      return `${action.kind} ${league} slot ${action.slot}: ${formatUsdc(action.amount)} mUSDC`;
    case "liquidate":
      return `${action.kind} ${league} slot ${action.slot}`;
    case "resolve_market":
      return `${action.kind} ${league} slot ${action.slot}`;
    case "claim_lp_residuals":
      return `${action.kind} ${league} slot ${action.slot}: ${formatUsdc(action.amount)} winning tokens`;
    case "redeem_seed":
      return `${action.kind} ${league} slot ${action.slot}: ${formatUsdc(action.amount)} mUSDC`;
    case "run_checkpoint":
      return `${action.kind} ${league}`;
    case "claim_creator_fee":
      return `${action.kind} ${league}: ${formatUsdc(action.amount)} mUSDC`;
    case "sweep":
      return `${action.kind} ${league}${action.hasSource ? "" : " (SOL only)"}`;
    case "start_league":
      return `${action.kind} ${league}`;
  }
}

// ---------------------------------------------------------------------------
// From an action to its transaction

/** A transaction of plain instructions, or a priced one whose instructions are built from a fresh Pyth update. */
export type Built =
  | { type: "plain"; ixs: TransactionInstruction[] }
  | {
      type: "priced";
      /** A checkpoint's price must be stamped at or after this (Unix seconds). */
      notBeforeSecs?: number;
      build: (update: ProUpdate, precedingIxs: number) => TransactionInstruction[];
    };

/** The instructions of `action`, sent by `keeper`. `newMarketId` draws the id of a market that is about to be created. */
export function toInstructions(action: Action, keeper: PublicKey, newMarketId: () => bigint): Built {
  const league = action.league;
  switch (action.kind) {
    case "ensure_atas":
      return { type: "plain", ixs: action.owners.map((owner) => ensureAtaIx(keeper, owner)) };
    case "create_market":
      return {
        type: "plain",
        ixs: [
          computeLimitIx(PM_AMM_CU_LIMIT),
          createSpectatorMarketIx({ creator: keeper, league, slot: action.slot, marketId: newMarketId(), initialPriceBps: action.initialPriceBps }),
        ],
      };
    case "seed_market":
      return {
        type: "plain",
        ixs: [computeLimitIx(PM_AMM_CU_LIMIT), depositLiquidityIx({ lp: keeper, marketId: action.marketId, amount: action.amount })],
      };
    case "start_league":
      return { type: "plain", ixs: [startLeagueIx({ league })] };
    case "resolve_market":
      return { type: "plain", ixs: [resolveSpectatorMarketIx({ cranker: keeper, league, slot: action.slot, marketId: action.marketId })] };
    case "claim_lp_residuals": {
      const m = pmAmmMarketAccounts(action.marketId);
      return {
        type: "plain",
        ixs: [
          computeLimitIx(PM_AMM_CU_LIMIT),
          ensureAtaIx(keeper, keeper, m.yesMint),
          ensureAtaIx(keeper, keeper, m.noMint),
          claimLpResidualsIx({ lp: keeper, marketId: action.marketId }),
        ],
      };
    }
    case "redeem_seed": {
      const m = pmAmmMarketAccounts(action.marketId);
      return {
        type: "plain",
        ixs: [
          computeLimitIx(PM_AMM_CU_LIMIT),
          ensureAtaIx(keeper, keeper),
          ensureAtaIx(keeper, keeper, m.yesMint),
          ensureAtaIx(keeper, keeper, m.noMint),
          claimWinningsIx({ trader: keeper, marketId: action.marketId, amount: action.amount }),
        ],
      };
    }
    case "claim_creator_fee":
      return { type: "plain", ixs: [ensureAtaIx(keeper, keeper), claimCreatorFeeIx({ creator: keeper, league })] };
    case "sweep":
      return { type: "plain", ixs: [ensureAtaIx(keeper, keeper), sweepIx({ creator: keeper, league, hasSource: action.hasSource })] };
    case "liquidate":
      return {
        type: "priced",
        build: (update, precedingIxs) => liquidateIxs(update, { cranker: keeper, league, slot: action.slot, precedingIxs }),
      };
    case "run_checkpoint":
      return {
        type: "priced",
        notBeforeSecs: Number(action.notBeforeUs / 1_000_000n),
        build: (update, precedingIxs) => runCheckpointIxs(update, { cranker: keeper, league, precedingIxs }),
      };
  }
}

// ---------------------------------------------------------------------------
// Failures

/** Perpathon errors that mean the price was refused as too old or too early: worth a fresh price. */
export const isStalePriceFailure = (text: string): boolean => perpathonError(text, { assumeProgram: true })?.name === "StalePrice";

/**
 * A failure that only says somebody got there first or the moment has not come: not an error of the keeper, nothing to
 * back off from. Keyed on the program that failed first, so a pm-AMM code never passes for a Perpathon one.
 */
export function isBenignFailure(action: Action, text: string): boolean {
  const perpathon = perpathonError(text)?.name;
  const pmAmm = pmAmmError(text)?.name;
  switch (action.kind) {
    case "start_league":
      return perpathon === "AlreadyStarted" || perpathon === "TooEarly";
    case "liquidate":
      return perpathon === "NotLiquidatable" || perpathon === "NotAlive" || perpathon === "NotLive";
    case "run_checkpoint":
      return perpathon === "CheckpointNotDue" || perpathon === "NotLive";
    case "create_market":
      return perpathon === "MarketExists" || perpathon === "NotAlive";
    case "resolve_market":
      // already settled by someone else, or the chain's clock has not reached the market's end yet
      return pmAmm === "MarketAlreadyResolved" || pmAmm === "MarketNotExpired";
    case "seed_market":
      return pmAmm === "MarketExpired";
    case "claim_lp_residuals":
      // the position was already claimed: the chain read behind this plan was a moment older than the last claim
      return pmAmm === "NoResidualsToClaim";
    case "redeem_seed":
      // the winning tokens were already redeemed (claim_winnings burns them): the same stale read
      return pmAmm === "InsufficientBalance";
    case "claim_creator_fee":
      return perpathon === "AlreadyClaimed" || perpathon === "NothingToClaim";
    case "ensure_atas":
    case "sweep":
      return false;
  }
}

/** Keeps an action that failed from being sent again at once: the wait doubles with each failure in a row, up to a cap. */
export class Cooldowns {
  private readonly state = new Map<string, { failures: number; until: number }>();

  constructor(
    private readonly baseMs = 6_000,
    private readonly maxMs = 120_000,
  ) {}

  fail(key: string, nowMs: number): void {
    const failures = (this.state.get(key)?.failures ?? 0) + 1;
    const wait = Math.min(this.baseMs * 2 ** (failures - 1), this.maxMs);
    this.state.set(key, { failures, until: nowMs + wait });
  }

  ok(key: string): void {
    this.state.delete(key);
  }

  blocked(key: string, nowMs: number): boolean {
    return (this.state.get(key)?.until ?? 0) > nowMs;
  }
}

/** The pause before the next pass: 3 s, doubled for each failed pass in a row, at most a minute. */
export function passDelayMs(failedPasses: number): number {
  return Math.min(3_000 * 2 ** Math.min(failedPasses, 10), 60_000);
}

/** Runs `fn`, and again after a failure (pausing `baseMs`, then twice that, ...) up to `attempts` times in all. */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: {
    attempts: number;
    baseMs: number;
    sleep?: (ms: number) => Promise<void>;
    /** Errors worth another try; default: all. */
    retryable?: (error: unknown) => boolean;
  },
): Promise<T> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt + 1 >= options.attempts || (options.retryable && !options.retryable(error))) throw error;
      await sleep(options.baseMs * 2 ** attempt);
    }
  }
}

// ---------------------------------------------------------------------------
// Command line

export type KeeperArgs = {
  /** Only this league. */
  league: PublicKey | undefined;
  /** Only the leagues of this creator (default: the keeper wallet's own). */
  creator: PublicKey | undefined;
  /** One pass, then exit. */
  once: boolean;
  /** Without it the keeper prints what it would do and sends nothing. */
  send: boolean;
  help: boolean;
};

export const KEEPER_USAGE = `Usage: npm run keeper -- [--league <pk> | --creator <pk>] [--once] [--send]

  --league <pk>    only this league
  --creator <pk>   only the leagues of this creator (default: the keeper wallet's own)
  --once           one pass, then exit
  --send           really send the transactions. Without it the keeper only prints what it would do.
`;

/** Parses the command line. Error messages never repeat a value: it might be a secret typed in the wrong place. */
export function parseKeeperArgs(argv: string[]): KeeperArgs {
  const args: KeeperArgs = { league: undefined, creator: undefined, once: false, send: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--once") args.once = true;
    else if (flag === "--send") args.send = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else if (flag === "--league" || flag === "--creator") {
      const value = argv[++i];
      let key: PublicKey;
      try {
        if (value === undefined || value.startsWith("--")) throw new Error("missing");
        key = new PublicKey(value);
      } catch {
        throw new Error(`${flag} needs a public key`);
      }
      if (flag === "--league") args.league = key;
      else args.creator = key;
    } else if (flag.startsWith("--")) throw new Error(`unknown option ${flag.slice(0, 32)}`);
    else throw new Error("unexpected argument");
  }
  if (args.league && args.creator) throw new Error("use either --league or --creator, not both");
  return args;
}
