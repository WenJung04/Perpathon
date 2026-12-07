// The keeper: keeps leagues running without anyone at the keyboard. Every 3 s it reads the chain, plans what each
// league needs next (`scripts/lib/keeper-steps.ts`, pure and tested) and sends it:
//
//   REGISTRATION  make a survival market for each of the first 8 joiners and put 50 mUSDC into it; start the league at its start time
//   LIVE          liquidate runners below maintenance; run the checkpoint at its deadline
//   FINISHED      settle the markets, then claim the creator's fee, then sweep the market authority
//
//   npm run keeper -- [--league <pk> | --creator <pk>] [--once] [--send]
//
// NOTHING IS SENT WITHOUT `--send`: by default the keeper only prints what it would do. With `--send` it spends the
// keeper wallet's (KEYPAIR_PATH) SOL for fees and mUSDC for market liquidity. Without `--league` or `--creator` it works
// on the leagues that wallet created. Stop it with Ctrl-C: it finishes the transaction in flight first.
//
// Logs carry public keys, action names and signatures only; the RPC URL, the Pyth key and the keypair are never printed.
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { AccountLayout } from "@solana/spl-token";
import { PublicKey, type Connection, type Keypair } from "@solana/web3.js";
import { parseClockUnixTimestamp } from "../app/lib/chainClock.ts";
import {
  ataOf,
  decodeLeague,
  failureText,
  fetchAllLeagues,
  fetchProUpdate,
  getConnection,
  getPmAmmProgram,
  getProgram,
  loadConfig,
  loadDeployer,
  lpPositionPda,
  marketAuthorityPda,
  marksE6,
  mask,
  PM_AMM_PROGRAM_ID,
  PM_AMM_PROTOCOL_DAO,
  sendIxs,
  sendPriced,
  type LeagueView,
} from "./lib/client.ts";
import {
  actionKey,
  Cooldowns,
  describeAction,
  isBenignFailure,
  isStalePriceFailure,
  KEEPER_USAGE,
  lpResiduals,
  MAX_FEATURED,
  needsMarks,
  parseKeeperArgs,
  passDelayMs,
  plan,
  PRICED_RETRIES,
  toInstructions,
  withRetry,
  type Action,
  type KeeperArgs,
  type LeagueFacts,
  type Marks,
  type MarketFacts,
} from "./lib/keeper-steps.ts";

// ---------------------------------------------------------------------------
// One pass: read, plan, send at most one action per league

/** A league to look at: its address and its decoded account. */
export type Tracked = { address: PublicKey; league: LeagueView };

/** Everything a pass does to the outside world, so that a pass can be tested with stand-ins. */
export type Deps = {
  /** The wallet that sends (and the creator of the leagues whose market, fee and sweep steps it takes). */
  keeper: PublicKey;
  /** The cluster's time in Unix seconds. */
  chainNow(): Promise<number>;
  /** The leagues to look at this pass. */
  leagues(): Promise<Tracked[]>;
  facts(tracked: Tracked): Promise<LeagueFacts>;
  /** Marks from a fresh Pyth update; null when none can be had. */
  marks(): Promise<Marks | null>;
  /** Sends the action's transaction and returns its signature. Throws when it fails. */
  perform(action: Action): Promise<string>;
  log(message: string): void;
  /** The local clock in ms: for cooldowns only, never for the league's time. */
  clockMs(): number;
};

export type KeeperState = {
  cooldowns: Cooldowns;
  /** Leagues with nothing left to do, ever; they are not read again. */
  done: Set<string>;
  /** What was printed last for each league, so that an unchanged plan is printed once. */
  printed: Map<string, string>;
};

export const newState = (): KeeperState => ({ cooldowns: new Cooldowns(), done: new Set(), printed: new Map() });

export type PassResult = {
  /** Every read worked (a failed transaction is not a failed pass). */
  ok: boolean;
  /** Transactions sent. */
  sent: number;
  /** Leagues looked at, and how many of them are done for good. */
  leagues: number;
  done: number;
};

const firstLine = (error: unknown): string => mask(((error as Error)?.message ?? String(error)).split("\n")[0] ?? "");

/**
 * What went wrong, for a FAILED line: the first line, then the last log lines that name an error. A failed simulation's
 * first line says only "Simulation failed", and the reason is further down in the program's log.
 */
export function failureDetail(error: unknown): string {
  const head = firstLine(error);
  const clues = failureText(error)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && /error|fail|insufficient|exceeded|invalid|custom program/i.test(line) && !head.startsWith(line.slice(0, 40)))
    .slice(-3);
  return mask([head, ...clues].join(" | ")).slice(0, 500);
}

const shortKey = (key: PublicKey): string => `${key.toBase58().slice(0, 4)}..${key.toBase58().slice(-4)}`;

/**
 * One pass over the leagues. For each league it plans from fresh reads and sends the FIRST action that is not cooling
 * down after a failure, then leaves the league alone until the next pass re-reads it: no action is planned from the
 * state before an earlier one. With `send` false it prints the plan and sends nothing.
 *
 * A league that cannot be read or whose action fails does not stop the others; the failure is logged and, for an
 * action, the action waits longer after each failure in a row.
 */
export async function runPass(deps: Deps, options: { send: boolean; once?: boolean }, state: KeeperState): Promise<PassResult> {
  const result: PassResult = { ok: true, sent: 0, leagues: 0, done: 0 };
  const now = await deps.chainNow();
  const tracked = (await deps.leagues()).filter((t) => !state.done.has(t.address.toBase58()));
  result.leagues = tracked.length;

  let marks: Marks | null = null;
  if (tracked.some((t) => needsMarks(t.league, now))) {
    try {
      marks = await deps.marks();
    } catch (error) {
      deps.log(`no prices this pass (${firstLine(error)}): liquidations wait`);
    }
  }

  for (const t of tracked) {
    const name = `league ${shortKey(t.address)}`;
    try {
      const facts = await deps.facts(t);
      const p = plan(t.league, now, marks, { keeper: deps.keeper, facts });
      const todo = p.actions.filter((a) => !state.cooldowns.blocked(actionKey(a), deps.clockMs()));

      const summary = [
        `${name} ${t.league.status} ${t.league.playerCount} runners, chain time ${now}`,
        ...p.actions.map((a) => `  ${state.cooldowns.blocked(actionKey(a), deps.clockMs()) ? "waiting (failed lately)" : "plan"}: ${describeAction(a)}`),
        ...p.notes.map((n) => `  note: ${n}`),
        ...(p.done ? ["  nothing left to do for this league"] : p.actions.length === 0 ? ["  nothing to do"] : []),
      ].join("\n");
      if (options.once || state.printed.get(t.address.toBase58()) !== summary) deps.log(summary);
      state.printed.set(t.address.toBase58(), summary);

      if (p.done) {
        state.done.add(t.address.toBase58());
        result.done += 1;
        continue;
      }
      const action = todo[0];
      if (!options.send) {
        if (action) deps.log(`  dry run: would send ${action.kind} first (add --send to send)`);
        continue;
      }
      if (!action) continue;

      const key = actionKey(action);
      try {
        const signature = await deps.perform(action);
        state.cooldowns.ok(key);
        result.sent += 1;
        deps.log(`  sent ${describeAction(action)}: ${signature}`);
      } catch (error) {
        state.cooldowns.fail(key, deps.clockMs());
        const text = failureText(error);
        if (isBenignFailure(action, text)) deps.log(`  skipped ${describeAction(action)}: ${firstLine(error)}`);
        else deps.log(`  FAILED ${describeAction(action)}: ${failureDetail(error)}`);
      }
    } catch (error) {
      result.ok = false;
      deps.log(`${name}: cannot read it right now (${firstLine(error)})`);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// The real world

const DISCOVERY_MS = 60_000;
const READ_RETRY = { attempts: 3, baseMs: 400 };

/** The cluster's clock sysvar: what the program judges deadlines and price ages by (the local clock is not). */
async function readChainNow(connection: Connection): Promise<number> {
  const info = await withRetry(() => connection.getAccountInfo(new PublicKey("SysvarC1ock11111111111111111111111111111111"), "confirmed"), READ_RETRY);
  if (!info) throw new Error("clock sysvar not found");
  return parseClockUnixTimestamp(info.data);
}

/** `getMultipleAccountsInfo` in chunks of 100. */
async function readAccounts(connection: Connection, keys: PublicKey[]) {
  const infos = [];
  for (let i = 0; i < keys.length; i += 100) {
    infos.push(...(await withRetry(() => connection.getMultipleAccountsInfo(keys.slice(i, i + 100), "confirmed"), READ_RETRY)));
  }
  return infos;
}

type PmAmmMarketAccount = {
  marketId: { toString(): string };
  endTs: { toNumber(): number };
  resolved: boolean;
  winningSide: number;
  totalLpShares: { isZero(): boolean };
  cumYesPerShare: { toString(): string };
  cumNoPerShare: { toString(): string };
  yesMint: PublicKey;
  noMint: PublicKey;
};

type PmAmmLpPositionAccount = {
  shares: { toString(): string };
  yesPerShareCheckpoint: { toString(): string };
  noPerShareCheckpoint: { toString(): string };
  excessYes: { toString(): string };
  excessNo: { toString(): string };
};

function realDeps(args: KeeperArgs, connection: Connection, keeper: Keypair): Deps {
  const program = getProgram(connection);
  const pmAmm = getPmAmmProgram(connection);
  const creator = args.creator ?? keeper.publicKey;
  let tracked: PublicKey[] = args.league ? [args.league] : [];
  let discoveredAt = 0;
  let missingReported = false;
  const log = (message: string) => console.log(`${new Date().toISOString()} ${mask(message)}`);

  return {
    keeper: keeper.publicKey,
    clockMs: () => Date.now(),
    log,
    chainNow: () => readChainNow(connection),

    async leagues() {
      if (!args.league && Date.now() - discoveredAt >= DISCOVERY_MS) {
        // A getProgramAccounts read of every league: not every pass.
        const all = await withRetry(() => fetchAllLeagues(program), READ_RETRY);
        tracked = all.filter((l) => l.league.creator.equals(creator)).map((l) => l.address);
        discoveredAt = Date.now();
      }
      const infos = await readAccounts(connection, tracked);
      const found = tracked.flatMap((address, i) => {
        const info = infos[i];
        if (!info || !info.owner.equals(program.programId)) return [];
        return [{ address, league: decodeLeague(info.data) }];
      });
      if (args.league && found.length === 0 && !missingReported) {
        missingReported = true;
        log(`league ${shortKey(args.league)} was not found: is it a Perpathon league on this cluster?`);
      }
      return found;
    },

    async facts({ address, league }) {
      const authority = marketAuthorityPda(address);
      const authorityAta = ataOf(authority);
      const daoAta = ataOf(PM_AMM_PROTOCOL_DAO);
      const keeperAta = ataOf(keeper.publicKey);
      const slots = league.players.slice(0, MAX_FEATURED).filter((p) => p.spectatorMarket !== null);
      const infos = await readAccounts(connection, [
        authority,
        authorityAta,
        daoAta,
        keeperAta,
        keeper.publicKey,
        ...slots.map((p) => p.spectatorMarket!),
      ]);
      const [authorityInfo, authorityAtaInfo, daoInfo, keeperAtaInfo, keeperInfo] = infos;
      const tokenAmount = (info: typeof authorityInfo) => (info && info.data.length >= AccountLayout.span ? AccountLayout.decode(info.data).amount : 0n);

      const markets: Record<number, MarketFacts | null> = {};
      const decoded: Record<number, PmAmmMarketAccount> = {};
      slots.forEach((p, i) => {
        const info = infos[5 + i];
        try {
          if (!info || !info.owner.equals(PM_AMM_PROGRAM_ID)) throw new Error("not a pm-AMM account");
          const market = pmAmm.coder.accounts.decode("market", info.data) as PmAmmMarketAccount;
          decoded[p.index] = market;
          markets[p.index] = {
            marketId: BigInt(market.marketId.toString()),
            endTs: market.endTs.toNumber(),
            resolved: market.resolved,
            winningSide: market.winningSide,
            seeded: !market.totalLpShares.isZero(),
          };
        } catch {
          markets[p.index] = null;
        }
      });

      // What is left of the keeper's seed in each settled market (its position's unclaimed residuals, and the YES/NO it holds): read only once
      // a market has settled, so a race that is still running costs no extra read.
      const settled = slots.filter((p) => markets[p.index]?.resolved && decoded[p.index]);
      if (settled.length > 0) {
        const keys = settled.flatMap((p) => {
          const m = decoded[p.index]!;
          return [lpPositionPda(p.spectatorMarket!, keeper.publicKey), ataOf(keeper.publicKey, m.yesMint), ataOf(keeper.publicKey, m.noMint)];
        });
        const held = await readAccounts(connection, keys);
        settled.forEach((p, i) => {
          const [lpInfo, yesInfo, noInfo] = [held[3 * i], held[3 * i + 1], held[3 * i + 2]];
          let residualYes = 0n;
          let residualNo = 0n;
          if (lpInfo && lpInfo.owner.equals(PM_AMM_PROGRAM_ID)) {
            try {
              const position = pmAmm.coder.accounts.decode("lpPosition", lpInfo.data) as PmAmmLpPositionAccount;
              const market = decoded[p.index]!;
              ({ yes: residualYes, no: residualNo } = lpResiduals({
                shares: BigInt(position.shares.toString()),
                cumYes: BigInt(market.cumYesPerShare.toString()),
                cumNo: BigInt(market.cumNoPerShare.toString()),
                checkpointYes: BigInt(position.yesPerShareCheckpoint.toString()),
                checkpointNo: BigInt(position.noPerShareCheckpoint.toString()),
                excessYes: BigInt(position.excessYes.toString()),
                excessNo: BigInt(position.excessNo.toString()),
              }));
            } catch {
              // an unreadable position counts as nothing to claim
            }
          }
          markets[p.index]!.stake = { residualYes, residualNo, yes: tokenAmount(yesInfo), no: tokenAmount(noInfo) };
        });
      }
      return {
        markets,
        authorityAta: authorityAtaInfo !== null,
        daoAta: daoInfo !== null,
        authorityLamports: BigInt(authorityInfo?.lamports ?? 0),
        authorityFees: tokenAmount(authorityAtaInfo),
        keeperUsdc: tokenAmount(keeperAtaInfo),
        keeperLamports: BigInt(keeperInfo?.lamports ?? 0),
      };
    },

    async marks() {
      return marksE6(await fetchProUpdate());
    },

    async perform(action) {
      const built = toInstructions(action, keeper.publicKey, () => BigInt(`0x${randomBytes(8).toString("hex")}`));
      if (built.type === "plain") return sendIxs(connection, keeper, built.ixs);
      // The price is fetched right before each send, never earlier; a refused price (Perpathon's 6000, and only
      // Perpathon's) is tried again with a fresh one, at most PRICED_RETRIES times.
      const { signature } = await sendPriced(connection, keeper, (update, preceding) => built.build(update, preceding), {
        retries: PRICED_RETRIES,
        retryOn: isStalePriceFailure,
        fetchUpdate: () => fetchProUpdate({ notBeforeSecs: built.notBeforeSecs }),
      });
      return signature;
    },
  };
}

// ---------------------------------------------------------------------------
// The loop

async function main(): Promise<void> {
  const args = parseKeeperArgs(process.argv.slice(2));
  if (args.help) {
    console.log(KEEPER_USAGE);
    return;
  }
  const config = loadConfig();
  const connection = getConnection(config);
  const keeper = loadDeployer();
  const deps = realDeps(args, connection, keeper);
  const state = newState();

  let stopping = false;
  let wake: (() => void) | undefined;
  process.on("SIGINT", () => {
    if (stopping) process.exit(130);
    stopping = true;
    deps.log("stopping after the current pass (press Ctrl-C again to quit now)");
    wake?.();
  });
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const scope = args.league ? `league ${shortKey(args.league)}` : `leagues of ${shortKey(args.creator ?? keeper.publicKey)}`;
  deps.log(
    `keeper ${shortKey(keeper.publicKey)} on ${scope}: ${args.send ? "SENDING transactions" : "dry run, nothing is sent (add --send to send)"}${args.once ? ", one pass" : ""}`,
  );

  let failedPasses = 0;
  let lastAlive = Date.now();
  for (;;) {
    let ok = true;
    let allDone = false;
    try {
      const result = await runPass(deps, { send: args.send, once: args.once }, state);
      ok = result.ok;
      allDone = Boolean(args.league) && result.leagues === 0 && state.done.size > 0;
    } catch (error) {
      ok = false;
      deps.log(`pass failed (${firstLine(error)})`);
    }
    failedPasses = ok ? 0 : failedPasses + 1;
    if (args.once) {
      process.exitCode = ok ? 0 : 1;
      return;
    }
    if (allDone) {
      deps.log("the league is done: nothing left for the keeper to do");
      return;
    }
    if (stopping) return;
    if (Date.now() - lastAlive >= 60_000) {
      deps.log(`alive: ${state.done.size} league(s) done${failedPasses > 0 ? `, ${failedPasses} failed pass(es) in a row` : ""}`);
      lastAlive = Date.now();
    }
    await pause(passDelayMs(failedPasses));
    if (stopping) return;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`keeper stopped: ${firstLine(error)}`);
    process.exitCode = 1;
  });
}
