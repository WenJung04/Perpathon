// End-to-end smoke test of Perpathon on devnet: a 3-player league with two
// spectator markets, run through every instruction.
//
//   npx tsx scripts/smoke.ts --phase setup       no prices needed
//   npx tsx scripts/smoke.ts --phase preflight   does Pyth Pro answer with a fresh price?
//   npx tsx scripts/smoke.ts --phase race        start, trade the first stage
//   npx tsx scripts/smoke.ts --phase finish      checkpoints, claims, markets
//   npx tsx scripts/smoke.ts --phase summary     the summary table of the latest league, read from the chain (no transactions)
//   npx tsx scripts/smoke.ts                     all of the above, in order
//
// Options: --start-in <secs> (default 600), --interval <secs> (180),
// --checkpoints <n> (2), --new (start a fresh league even if one is unfinished).
//
// Prices come from Pyth Pro (PYTH_API_KEY in .env, used here and never sent
// to a browser): every trade, liquidation and checkpoint fetches a signed update
// right before it is sent and carries it with an ed25519 verify instruction. The
// race and finish phases first fetch one update and exit 2, before spending
// anything, if that fails or the update is 5 s old or more. A price the program
// refuses as stale is fetched again and the transaction retried.
//
// Progress lives in `.keys/smoke-state.json` (git-ignored), next to the player
// keypairs `.keys/smoke-player-{A,B,C}.json`. Every step checks the chain
// before it acts, so a phase can be run again after a failure.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  ageSecs,
  ALIVE,
  ataOf,
  BN,
  CANCELLED,
  ChainClock,
  computeLimitIx,
  CUT,
  depositLiquidityIx,
  describeError,
  ensureAtaIx,
  explorerTx,
  fetchPmAmmMarket,
  fetchProUpdate,
  FINISHED,
  formatSol,
  formatUsdc,
  getConnection,
  getPmAmmProgram,
  getProgram,
  LEAGUE_STATUS,
  leaguePda,
  type LeagueAccount,
  liquidateIxs,
  LIVE,
  loadConfig,
  loadDeployer,
  loadKeypair,
  lpPositionPda,
  marketAuthorityPda,
  mask,
  pmAmmMarketAccounts,
  PM_AMM_CU_LIMIT,
  PM_AMM_PROTOCOL_DAO,
  REGISTRATION,
  requestFaucet,
  runCheckpointIxs,
  sendIxs,
  sendPriced,
  type SendPricedOptions,
  SLOT_STATUS,
  sleep,
  STALE_PRICE,
  SURVIVOR,
  swapIxs,
  tokenBalance,
  TOKEN_METADATA_PROGRAM_ID,
  tradeIxs,
  usdcBalance,
  type Config,
  type Market,
  type PerpathonProgram,
  type ProUpdate,
} from "./lib/client.ts";
import { REPO_ROOT } from "./lib/pyth.ts";

// ---------------------------------------------------------------------------
// Parameters

// SMOKE_KEYS_DIR points the keys and the state somewhere else, e.g. for a run against a local validator.
const KEYS_DIR = process.env.SMOKE_KEYS_DIR ?? path.join(REPO_ROOT, ".keys");
const STATE_PATH = path.join(KEYS_DIR, "smoke-state.json");

/** The preflight update must be younger than this. A liquidation or a checkpoint accepts 5 s, a trade 10 s. */
const PRO_MAX_AGE_SECS = 5;

const BUY_IN = 10_000_000n; // 10 mUSDC
const LP_DEPOSIT = 50_000_000n; // 50 mUSDC per market
const SWAP_IN = 5_000_000n; // the spectator buys YES with 5 mUSDC
const PLAYER_SOL = BigInt(0.05 * LAMPORTS_PER_SOL);
const MARKET_BUDGET_LAMPORTS = 0.1 * LAMPORTS_PER_SOL;
const INITIAL_PRICE_BPS = 3_200;
/** mUSDC a wallet must hold before the run; below this the faucet is asked. */
const PLAYER_USDC_NEEDED = BUY_IN + SWAP_IN + 5_000_000n;
const DEPLOYER_USDC_NEEDED = 2n * LP_DEPOSIT + 20_000_000n;

/** A stage counts as active at 10,000 chips of notional; trade 5% over, to be sure of it. */
const ACTIVE_NOTIONAL_E6 = 10_000_000_000n;
const TRADE_NOTIONAL_E6 = 10_500_000_000n;

const LEAGUE_DEFAULTS = { cutBps: 2_500, maxLeverage: 20, maintBps: 500, creatorFeeBps: 500 };

/** Player A goes long SOL, B short BTC, C stays idle. Slots follow join order. */
const PLAYERS = [
  { name: "A", role: "long SOL", market: "SOL" as Market, side: 1n },
  { name: "B", role: "short BTC", market: "BTC" as Market, side: -1n },
  { name: "C", role: "idle", market: null, side: 0n },
] as const;

/** Slots that get a spectator market. */
const FEATURED_SLOTS = [0, 1] as const;

// ---------------------------------------------------------------------------
// State

type SmokeState = {
  version: 1;
  leagueId: string;
  league: string;
  startTs: number;
  intervalSecs: number;
  numCheckpoints: number;
  /** pm-AMM market id by slot, chosen before the market is created. */
  marketIds: Record<string, string>;
  txs: { label: string; signature: string }[];
  baseline?: { sol: string; usdc: Record<string, string> };
  done: { setup?: number; race?: number; finish?: number };
};

function loadState(): SmokeState | undefined {
  return existsSync(STATE_PATH) ? (JSON.parse(readFileSync(STATE_PATH, "utf8")) as SmokeState) : undefined;
}

function saveState(state: SmokeState): void {
  mkdirSync(KEYS_DIR, { recursive: true });
  writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Context and output helpers

class Exit extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

type Player = { name: string; role: string; keypair: Keypair };

type Ctx = {
  config: Config;
  connection: Connection;
  program: PerpathonProgram;
  pmAmm: ReturnType<typeof getPmAmmProgram>;
  deployer: Keypair;
  players: Player[];
  clock: ChainClock;
  state: SmokeState;
  league: PublicKey;
  marketAuthority: PublicKey;
};

const log = (message: string) => console.log(message);
const step = (title: string) => console.log(`\n== ${title}`);
const short = (key: PublicKey | string) => {
  const s = key.toString();
  return `${s.slice(0, 4)}..${s.slice(-4)}`;
};

/** Sends one transaction, prints its explorer link and records it in the state. */
async function send(
  ctx: Ctx,
  label: string,
  payer: Keypair,
  instructions: TransactionInstruction[],
  extraSigners: Keypair[] = [],
  retryOn?: RegExp,
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const signature = await sendIxs(ctx.connection, payer, instructions, extraSigners);
      log(`  ${label}: ${explorerTx(signature, ctx.config)}`);
      ctx.state.txs.push({ label, signature });
      saveState(ctx.state);
      return signature;
    } catch (error) {
      const text = describeError(error);
      if (retryOn && retryOn.test(text) && attempt < 6) {
        log(`  ${label}: not yet (${text.split("\n")[0]}), retrying in 3s`);
        await sleep(3_000);
        continue;
      }
      throw new Error(`${label} failed: ${text}`);
    }
  }
}

/**
 * Like `send`, for a price-taking instruction: a fresh Pro update for every
 * attempt, a retry on a refused price, the explorer link and the state entry.
 * `build` makes the `[ed25519, programIx]` pair from the update.
 */
async function sendPricedTx(
  ctx: Ctx,
  label: string,
  payer: Keypair,
  build: (update: ProUpdate, precedingIxs: number) => Promise<TransactionInstruction[]>,
  options: SendPricedOptions = {},
): Promise<{ signature: string; update: ProUpdate }> {
  try {
    const result = await sendPriced(ctx.connection, payer, build, {
      ...options,
      onRetry: (attempt, reason) => log(`  ${label}: ${reason}; fresh price, try ${attempt + 1}`),
    });
    log(`  ${label}: ${explorerTx(result.signature, ctx.config)}`);
    ctx.state.txs.push({ label, signature: result.signature });
    saveState(ctx.state);
    return result;
  } catch (error) {
    throw new Error(`${label} failed: ${describeError(error)}`);
  }
}

const fetchLeague = (ctx: Ctx): Promise<LeagueAccount> => ctx.program.account.league.fetch(ctx.league);

function chips(value: BN | bigint | number): string {
  return (Number(value.toString()) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function printLeague(league: LeagueAccount): void {
  log(
    `  league ${LEAGUE_STATUS[league.status]}, checkpoints ${league.checkpointsDone}/${league.numCheckpoints}, ` +
      `players ${league.playerCount}, pot ${formatUsdc(BigInt(league.pot.toString()))} mUSDC`,
  );
  for (let i = 0; i < league.playerCount; i++) {
    const slot = league.players[i]!;
    log(
      `    slot ${i} ${short(slot.owner)} ${SLOT_STATUS[slot.status]} cash ${chips(slot.cash)} ` +
        `stage notional ${chips(slot.stageNotional)} final ${chips(slot.finalEquity)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Prices

/** One Pro update must come back and be under PRO_MAX_AGE_SECS old. True if so. */
async function proFresh(): Promise<boolean> {
  let update: ProUpdate;
  try {
    update = await fetchProUpdate();
  } catch (error) {
    log(`  Pyth Pro: ${mask((error as Error).message)}`);
    return false;
  }
  const age = ageSecs(update);
  const fresh = age < PRO_MAX_AGE_SECS;
  log(
    `  Pyth Pro update ${update.timestampUs} us, ${age.toFixed(2)}s old, ${fresh ? "ok" : "STALE"}: ` +
      `SOL ${update.prices.SOL}, BTC ${update.prices.BTC}, ETH ${update.prices.ETH}`,
  );
  if (!fresh) log(`\nThe update is ${age.toFixed(2)}s old (limit ${PRO_MAX_AGE_SECS}s). Check this machine's clock and run again.`);
  return fresh;
}

async function requireProPrices(what: string): Promise<void> {
  log(`price check before ${what}:`);
  if (!(await proFresh())) throw new Exit(2, `no fresh Pyth Pro price before ${what}`);
}

// ---------------------------------------------------------------------------
// Setup (no prices needed)

function loadPlayers(): Player[] {
  mkdirSync(KEYS_DIR, { recursive: true });
  return PLAYERS.map(({ name, role }) => {
    const file = path.join(KEYS_DIR, `smoke-player-${name}.json`);
    if (!existsSync(file)) {
      writeFileSync(file, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
    }
    return { name, role, keypair: loadKeypair(file) };
  });
}

async function exists(ctx: Ctx, key: PublicKey): Promise<boolean> {
  return (await ctx.connection.getAccountInfo(key, "confirmed")) !== null;
}

async function sol(ctx: Ctx, key: PublicKey): Promise<bigint> {
  return BigInt(await ctx.connection.getBalance(key, "confirmed"));
}

/** Waits (up to 60 s) for `owner`'s mUSDC to reach `needed`. */
async function waitForUsdc(ctx: Ctx, owner: PublicKey, needed: bigint): Promise<bigint> {
  let balance = await usdcBalance(ctx.connection, owner);
  for (let i = 0; i < 30 && balance < needed; i++) {
    await sleep(2_000);
    balance = await usdcBalance(ctx.connection, owner);
  }
  return balance;
}

async function fundWallets(ctx: Ctx): Promise<void> {
  step("fund players and get mUSDC");
  const deployerKey = ctx.deployer.publicKey;
  for (const player of ctx.players) {
    const key = player.keypair.publicKey;
    const lamports = await sol(ctx, key);
    const instructions: TransactionInstruction[] = [];
    if (lamports < PLAYER_SOL - 5_000_000n) {
      instructions.push(SystemProgram.transfer({ fromPubkey: deployerKey, toPubkey: key, lamports: PLAYER_SOL - lamports }));
    }
    if (!(await exists(ctx, ataOf(key)))) instructions.push(ensureAtaIx(deployerKey, key));
    if (instructions.length === 0) {
      log(`  player ${player.name} (${short(key)}) has ${formatSol(lamports)} SOL and an mUSDC account`);
      continue;
    }
    await send(ctx, `fund player ${player.name} (${short(key)}): ${formatSol(PLAYER_SOL)} SOL + mUSDC account`, ctx.deployer, instructions);
  }

  const wallets: { name: string; key: PublicKey; needed: bigint }[] = [
    { name: "deployer", key: deployerKey, needed: DEPLOYER_USDC_NEEDED },
    ...ctx.players.map((p) => ({ name: `player ${p.name}`, key: p.keypair.publicKey, needed: PLAYER_USDC_NEEDED })),
  ];
  if (!(await exists(ctx, ataOf(deployerKey)))) {
    await send(ctx, "deployer mUSDC account", ctx.deployer, [ensureAtaIx(deployerKey, deployerKey)]);
  }
  for (const wallet of wallets) {
    let balance = await usdcBalance(ctx.connection, wallet.key);
    if (balance < wallet.needed) {
      try {
        const result = await requestFaucet(wallet.key, ctx.config.faucetUrl);
        log(`  faucet -> ${wallet.name} (${short(wallet.key)}): ${result.amount ?? "?"} mUSDC, tx ${result.signature ?? "?"}`);
      } catch (error) {
        log(`  faucet for ${wallet.name}: ${mask((error as Error).message)}`);
      }
      balance = await waitForUsdc(ctx, wallet.key, wallet.needed);
    }
    if (balance < wallet.needed) {
      throw new Error(`${wallet.name} has ${formatUsdc(balance)} mUSDC, needs ${formatUsdc(wallet.needed)}`);
    }
    log(`  ${wallet.name} (${short(wallet.key)}): ${formatUsdc(balance)} mUSDC`);
  }
}

async function createLeague(ctx: Ctx): Promise<void> {
  const { state } = ctx;
  if (await ctx.connection.getAccountInfo(ctx.league, "confirmed")) {
    log(`  league ${ctx.league.toBase58()} exists`);
    return;
  }
  const now = await ctx.clock.sync();
  if (state.startTs < now + 60) throw new Error(`the league start (${state.startTs}) is already past; run setup again with --new`);
  const params = {
    leagueId: new BN(state.leagueId),
    buyIn: new BN(BUY_IN.toString()),
    startTs: new BN(state.startTs),
    checkpointInterval: new BN(state.intervalSecs),
    numCheckpoints: state.numCheckpoints,
    ...LEAGUE_DEFAULTS,
    marketBudgetLamports: new BN(MARKET_BUDGET_LAMPORTS),
  };
  const ix = await ctx.program.methods
    .createLeague(params)
    .accountsPartial({
      creator: ctx.deployer.publicKey,
      league: ctx.league,
      marketAuthority: ctx.marketAuthority,
      mint: ctx.config.mint,
      vault: ataOf(ctx.league),
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  await send(ctx, `create_league #${state.leagueId} (start ${new Date(state.startTs * 1000).toISOString()})`, ctx.deployer, [
    computeLimitIx(300_000),
    ix,
  ]);
}

async function joinPlayers(ctx: Ctx): Promise<void> {
  for (const player of ctx.players) {
    const league = await fetchLeague(ctx);
    const joined = league.players.slice(0, league.playerCount).some((s) => s.owner.equals(player.keypair.publicKey));
    if (joined) {
      log(`  player ${player.name} already joined`);
      continue;
    }
    const ix = await ctx.program.methods
      .joinLeague()
      .accountsPartial({
        player: player.keypair.publicKey,
        league: ctx.league,
        mint: ctx.config.mint,
        playerToken: ataOf(player.keypair.publicKey),
        vault: ataOf(ctx.league),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
    await send(ctx, `join_league ${player.name}`, player.keypair, [ix]);
  }
}

async function createMarkets(ctx: Ctx): Promise<void> {
  const creator = ctx.deployer.publicKey;
  for (const slot of FEATURED_SLOTS) {
    const league = await fetchLeague(ctx);
    if (!league.players[slot]!.spectatorMarket.equals(PublicKey.default)) {
      log(`  slot ${slot} already has market ${league.players[slot]!.spectatorMarket.toBase58()}`);
      continue;
    }
    const marketId = (ctx.state.marketIds[slot] ??= BigInt(`0x${randomBytes(8).toString("hex")}`).toString());
    saveState(ctx.state);
    const m = pmAmmMarketAccounts(marketId);
    const ix = await ctx.program.methods
      .createSpectatorMarket(slot, new BN(marketId), INITIAL_PRICE_BPS)
      .accountsPartial({
        creator,
        league: ctx.league,
        marketAuthority: ctx.marketAuthority,
        market: m.market,
        collateralMint: ctx.config.mint,
        yesMint: m.yesMint,
        noMint: m.noMint,
        pmVault: m.vault,
        yesMetadata: m.yesMetadata,
        noMetadata: m.noMetadata,
        tokenMetadataProgram: TOKEN_METADATA_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        rent: SYSVAR_RENT_PUBKEY,
        pmAmmProgram: ctx.config.pmAmmProgramId,
      })
      .instruction();
    await send(ctx, `create_spectator_market slot ${slot} (market ${short(m.market)})`, ctx.deployer, [computeLimitIx(PM_AMM_CU_LIMIT), ix]);
  }
}

async function seedMarkets(ctx: Ctx): Promise<void> {
  const creator = ctx.deployer.publicKey;
  // pm-AMM pays half of every swap fee to the DAO and half to the market
  // authority, in mUSDC, and needs both accounts to exist.
  const ataExists = new Map<string, boolean>();
  for (const owner of [ctx.marketAuthority, PM_AMM_PROTOCOL_DAO]) ataExists.set(owner.toBase58(), await exists(ctx, ataOf(owner)));
  const missing = [ctx.marketAuthority, PM_AMM_PROTOCOL_DAO].filter((owner) => !ataExists.get(owner.toBase58()));
  if (missing.length > 0) {
    await send(ctx, "mUSDC accounts of the market authority and the pm-AMM DAO", ctx.deployer, missing.map((owner) => ensureAtaIx(creator, owner)));
  }
  for (const slot of FEATURED_SLOTS) {
    const marketId = ctx.state.marketIds[slot]!;
    const m = pmAmmMarketAccounts(marketId);
    if (await ctx.connection.getAccountInfo(lpPositionPda(m.market, creator), "confirmed")) {
      log(`  slot ${slot} market already has the deployer's liquidity`);
      continue;
    }
    const ix = await depositLiquidityIx(ctx.pmAmm, creator, marketId, LP_DEPOSIT);
    await send(ctx, `deposit_liquidity slot ${slot}: ${formatUsdc(LP_DEPOSIT)} mUSDC`, ctx.deployer, [computeLimitIx(PM_AMM_CU_LIMIT), ix]);
  }
}

async function setup(ctx: Ctx): Promise<void> {
  step("setup");
  log(`  league ${ctx.league.toBase58()}, start ${new Date(ctx.state.startTs * 1000).toISOString()}, ` +
      `${ctx.state.numCheckpoints} checkpoints every ${ctx.state.intervalSecs}s`);
  await fundWallets(ctx);
  ctx.state.baseline ??= await snapshot(ctx);
  saveState(ctx.state);
  step("create the league");
  await createLeague(ctx);
  step("join the league");
  await joinPlayers(ctx);
  step("spectator markets for slots 0 and 1 (during registration)");
  await createMarkets(ctx);
  step("seed the markets");
  await seedMarkets(ctx);
  ctx.state.done.setup = Date.now();
  saveState(ctx.state);
  log(`\nsetup done. The league starts at ${new Date(ctx.state.startTs * 1000).toISOString()}.`);
  log("Next:  npx tsx scripts/smoke.ts --phase race");
}

// ---------------------------------------------------------------------------
// Race

/** base-asset size (e6) whose notional at `mark` (e6 USD) is `notionalE6`, rounded up. */
function sizeFor(notionalE6: bigint, mark: bigint): bigint {
  return (notionalE6 * 1_000_000n + mark - 1n) / mark;
}

/** Each alive trader of A and B fills ACTIVE_NOTIONAL_E6+ of notional if the stage does not have it yet. */
async function tradeStage(ctx: Ctx, label: string): Promise<void> {
  const league = await fetchLeague(ctx);
  for (const [index, plan] of PLAYERS.entries()) {
    if (plan.market === null) continue;
    const market = plan.market;
    const player = ctx.players[index]!;
    const slot = league.players[index]!;
    if (slot.status !== ALIVE) {
      log(`  ${label}: player ${player.name} is ${SLOT_STATUS[slot.status]}, no trade`);
      continue;
    }
    if (BigInt(slot.stageNotional.toString()) >= ACTIVE_NOTIONAL_E6) {
      log(`  ${label}: player ${player.name} already traded ${chips(slot.stageNotional)} chips this stage`);
      continue;
    }
    // The size comes from the update that is sent, so the fill is at its mark exactly.
    let size = 0n;
    let mark = 0n;
    const { update } = await sendPricedTx(
      ctx,
      `${label}: trade ${player.name} ${plan.role} (${market})`,
      player.keypair,
      async (update, precedingIxs) => {
        mark = update.marksE6[market];
        size = sizeFor(TRADE_NOTIONAL_E6, mark) * plan.side;
        return tradeIxs(ctx.program, {
          player: player.keypair.publicKey,
          league: ctx.league,
          market,
          sizeDelta: size,
          update,
          precedingIxs,
        });
      },
      { retries: 1 },
    );
    log(`    ${player.name}: size ${size} e6 at $${Number(mark) / 1e6} (Pro update ${update.timestampUs} us)`);
  }
}

async function startLeague(ctx: Ctx): Promise<void> {
  const league = await fetchLeague(ctx);
  if (league.status !== REGISTRATION) {
    log(`  league is already ${LEAGUE_STATUS[league.status]}`);
    return;
  }
  const startTs = league.startTs.toNumber();
  await ctx.clock.waitUntil(startTs + 1, "the league start");
  const ix = await ctx.program.methods.startLeague().accountsPartial({ league: ctx.league }).instruction();
  await send(ctx, "start_league", ctx.deployer, [ix], [], /TooEarly/);
}

/** Player C, who stays out of the race, buys YES on slot 0's market. */
async function spectate(ctx: Ctx): Promise<void> {
  const spectator = ctx.players[2]!.keypair;
  const marketId = ctx.state.marketIds[0]!;
  const m = pmAmmMarketAccounts(marketId);
  if ((await tokenBalance(ctx.connection, ataOf(spectator.publicKey, m.yesMint))) > 0n) {
    log("  the spectator already holds YES of slot 0");
    return;
  }
  const ixs = await swapIxs(ctx.pmAmm, spectator.publicKey, marketId, ctx.marketAuthority, "usdcToYes", SWAP_IN);
  await send(ctx, `swap: spectator C buys YES on slot 0 with ${formatUsdc(SWAP_IN)} mUSDC`, spectator, [computeLimitIx(PM_AMM_CU_LIMIT), ...ixs]);
  const yes = await tokenBalance(ctx.connection, ataOf(spectator.publicKey, m.yesMint));
  log(`  spectator C now holds ${formatUsdc(yes)} YES`);
}

/**
 * Both traders sit at about 1x, so `liquidate` must refuse slot 0 with
 * NotLiquidatable. That error comes after the Pro verification, so it shows the
 * liquidate wiring (accounts, ed25519 index, price window) works on this cluster.
 */
async function liquidateProbe(ctx: Ctx): Promise<void> {
  const league = await fetchLeague(ctx);
  if (league.status !== LIVE || league.players[0]!.status !== ALIVE) return;
  try {
    await sendPriced(
      ctx.connection,
      ctx.deployer,
      (update, precedingIxs) =>
        liquidateIxs(ctx.program, { cranker: ctx.deployer.publicKey, league: ctx.league, slot: 0, update, precedingIxs }),
    );
  } catch (error) {
    const text = describeError(error);
    if (/NotLiquidatable/.test(text)) {
      log("  liquidate slot 0: refused with NotLiquidatable, as it must be for a healthy player (verified price reached the check)");
      return;
    }
    throw new Error(`liquidate probe failed in an unexpected way: ${text}`);
  }
  throw new Error("liquidate probe: slot 0 was liquidated, but it is healthy");
}

async function race(ctx: Ctx): Promise<void> {
  step("race: start the league and trade the first stage");
  await startLeague(ctx);
  await tradeStage(ctx, "stage 1");
  await liquidateProbe(ctx);
  await spectate(ctx);
  printLeague(await fetchLeague(ctx));
  ctx.state.done.race = Date.now();
  saveState(ctx.state);
  log("\nrace done. Next:  npx tsx scripts/smoke.ts --phase finish");
}

// ---------------------------------------------------------------------------
// Finish

async function checkpoints(ctx: Ctx): Promise<void> {
  for (;;) {
    const league = await fetchLeague(ctx);
    if (league.status !== LIVE) return;
    const due = league.stageStartTs.toNumber() + league.checkpointInterval.toNumber();
    // The trades of this stage come first, every time round. After a checkpoint
    // they are what keeps the players alive, and if a run died between the
    // checkpoint and these trades, this is where the rerun makes them. They are
    // skipped when the stage already has its notional (tradeStage checks) and
    // when the stage is over (the program refuses a trade from `due` on).
    const stage = `stage ${league.checkpointsDone + 1}`;
    if ((await ctx.clock.sync()) < due) await tradeStage(ctx, stage);
    else log(`  ${stage}: its time is up, no trades`);
    await ctx.clock.waitUntil(due + 1, `checkpoint ${league.checkpointsDone + 1}`);
    // The price must be stamped at or after the deadline, so it is fetched after it.
    await sendPricedTx(
      ctx,
      `run_checkpoint ${league.checkpointsDone + 1}/${league.numCheckpoints}`,
      ctx.deployer,
      (update, precedingIxs) =>
        runCheckpointIxs(ctx.program, { cranker: ctx.deployer.publicKey, league: ctx.league, update, precedingIxs }),
      { fetchUpdate: () => fetchProUpdate({ notBeforeSecs: due }), retryOn: new RegExp(`${STALE_PRICE.source}|CheckpointNotDue`) },
    );
    printLeague(await fetchLeague(ctx));
  }
}

/** The same amounts as the program (`math.rs`, `claim.rs`), floored the same way. */
function bn(value: BN): bigint {
  return BigInt(value.toString());
}

function creatorFeeOf(league: LeagueAccount): bigint {
  const pot = bn(league.pot);
  return (pot * BigInt(league.creatorFeeBps)) / 10_000n;
}

/** What the league owes the player in `index`, in mUSDC base units: 0 unless it is FINISHED (or CANCELLED). */
function owedTo(league: LeagueAccount, index: number): bigint {
  const slot = league.players[index]!;
  if (league.status === CANCELLED) return bn(league.buyIn);
  if (league.status !== FINISHED) return 0n;
  const pool = bn(league.pot) - creatorFeeOf(league);
  const total = bn(league.totalFinalEquity);
  if (total === 0n) return pool / BigInt(league.playerCount); // nobody survived: equal shares
  if (slot.status !== SURVIVOR) return 0n;
  const share = (pool * bn(slot.finalEquity)) / total;
  return share < pool ? share : pool;
}

async function claimAll(ctx: Ctx): Promise<void> {
  const league = await fetchLeague(ctx);
  for (const [index, player] of ctx.players.entries()) {
    const slot = league.players[index]!;
    const key = player.keypair.publicKey;
    const owed = owedTo(league, index);
    if (owed === 0n) {
      log(`  player ${player.name} is ${SLOT_STATUS[slot.status]}: nothing to claim`);
      continue;
    }
    if (slot.claimed !== 0) {
      log(`  player ${player.name} already claimed ${formatUsdc(owed)} mUSDC`);
      continue;
    }
    const before = await usdcBalance(ctx.connection, key);
    const ix = await ctx.program.methods
      .claim()
      .accountsPartial({
        player: key,
        league: ctx.league,
        mint: ctx.config.mint,
        vault: ataOf(ctx.league),
        playerToken: ataOf(key),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .instruction();
    await send(ctx, `claim ${player.name} (${SLOT_STATUS[slot.status]})`, player.keypair, [ix]);
    const paid = (await usdcBalance(ctx.connection, key)) - before;
    log(`  player ${player.name} was paid ${formatUsdc(paid)} mUSDC`);
    if (paid !== owed) throw new Error(`player ${player.name} was paid ${formatUsdc(paid)} mUSDC, but the league owed ${formatUsdc(owed)}`);
  }
}

async function claimCreatorFee(ctx: Ctx): Promise<void> {
  const league = await fetchLeague(ctx);
  if (league.status !== FINISHED) {
    log("  no creator fee: the league was not finished");
    return;
  }
  if (league.creatorFeeClaimed !== 0) {
    log(`  creator fee already claimed (${formatUsdc(creatorFeeOf(league))} mUSDC)`);
    return;
  }
  const creator = ctx.deployer.publicKey;
  const before = await usdcBalance(ctx.connection, creator);
  const ix = await ctx.program.methods
    .claimCreatorFee()
    .accountsPartial({
      creator,
      league: ctx.league,
      mint: ctx.config.mint,
      vault: ataOf(ctx.league),
      creatorToken: ataOf(creator),
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  await send(ctx, "claim_creator_fee", ctx.deployer, [ix]);
  const paid = (await usdcBalance(ctx.connection, creator)) - before;
  log(`  creator fee: ${formatUsdc(paid)} mUSDC`);
  if (paid !== creatorFeeOf(league)) throw new Error(`the creator was paid ${formatUsdc(paid)} mUSDC, but the fee is ${formatUsdc(creatorFeeOf(league))}`);
}

async function resolveMarkets(ctx: Ctx): Promise<void> {
  for (const slot of FEATURED_SLOTS) {
    const m = pmAmmMarketAccounts(ctx.state.marketIds[slot]!);
    const market = await fetchPmAmmMarket(ctx.pmAmm, m.market);
    if (market.resolved) {
      log(`  slot ${slot} market already resolved`);
      continue;
    }
    await ctx.clock.waitUntil(market.endTs.toNumber() + 1, `the end of slot ${slot}'s market`);
    const ix = await ctx.program.methods
      .resolveSpectatorMarket(slot)
      .accountsPartial({
        cranker: ctx.deployer.publicKey,
        league: ctx.league,
        marketAuthority: ctx.marketAuthority,
        market: m.market,
        pmAmmProgram: ctx.config.pmAmmProgramId,
      })
      .instruction();
    await send(ctx, `resolve_spectator_market slot ${slot}`, ctx.deployer, [computeLimitIx(PM_AMM_CU_LIMIT), ix], [], /MarketNotExpired|0x1773|6003/);
  }
}

async function sweep(ctx: Ctx): Promise<void> {
  const creator = ctx.deployer.publicKey;
  const source = ataOf(ctx.marketAuthority);
  const hasSource = (await ctx.connection.getAccountInfo(source, "confirmed")) !== null;
  const solBefore = await sol(ctx, creator);
  const feesBefore = await usdcBalance(ctx.connection, creator);
  const ix = await ctx.program.methods
    .sweepMarketAuthority()
    .accountsPartial({
      creator,
      league: ctx.league,
      marketAuthority: ctx.marketAuthority,
      mint: ctx.config.mint,
      source: hasSource ? source : null,
      creatorToken: ataOf(creator),
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  await send(ctx, "sweep_market_authority", ctx.deployer, [ix]);
  const fees = (await usdcBalance(ctx.connection, creator)) - feesBefore;
  log(`  swept ${formatSol((await sol(ctx, creator)) - solBefore)} SOL and ${formatUsdc(fees)} mUSDC of swap fees`);
}

async function finish(ctx: Ctx): Promise<void> {
  if ((await fetchLeague(ctx)).status === REGISTRATION) {
    throw new Exit(1, "the league has not started: run --phase race first");
  }
  step("finish: checkpoints");
  await checkpoints(ctx);
  step("claims");
  await claimAll(ctx);
  step("creator fee");
  await claimCreatorFee(ctx);
  step("settle the spectator markets");
  await resolveMarkets(ctx);
  step("sweep the market authority");
  await sweep(ctx);
  // Only a FINISHED league closes the smoke league; otherwise a rerun can pick it up again.
  if ((await fetchLeague(ctx)).status === FINISHED) {
    ctx.state.done.finish = Date.now();
    saveState(ctx.state);
  }
}

// ---------------------------------------------------------------------------
// Summary

type Snapshot = { sol: string; usdc: Record<string, string> };

/** SOL (all wallets, summed) and mUSDC (per wallet). */
async function snapshot(ctx: Ctx): Promise<Snapshot> {
  const wallets = [ctx.deployer.publicKey, ...ctx.players.map((p) => p.keypair.publicKey)];
  let total = 0n;
  const usdc: Record<string, string> = {};
  for (const key of wallets) {
    total += await sol(ctx, key);
    usdc[key.toBase58()] = (await usdcBalance(ctx.connection, key)).toString();
  }
  return { sol: total.toString(), usdc };
}

async function summary(ctx: Ctx): Promise<boolean> {
  step("summary");
  const league = await fetchLeague(ctx);
  const failures: string[] = [];
  const now = await snapshot(ctx);
  const base = ctx.state.baseline;

  log(`league ${ctx.league.toBase58()}`);
  log(`  status ${LEAGUE_STATUS[league.status]}, checkpoints ${league.checkpointsDone}/${league.numCheckpoints}, ` +
      `pot ${formatUsdc(BigInt(league.pot.toString()))} mUSDC, trades ${league.tradeCount}, volume ${chips(league.volumeNotional)} chips`);
  if (league.status !== FINISHED) failures.push(`league is ${LEAGUE_STATUS[league.status]}, not FINISHED`);

  log("\nslot  player  pubkey        status      final chips   payout mUSDC  market resolved to");
  let survivorsPaid = 0;
  for (const [index, player] of ctx.players.entries()) {
    const slot = league.players[index]!;
    const key = player.keypair.publicKey.toBase58();
    const payout = slot.claimed !== 0 ? owedTo(league, index) : 0n;
    if (slot.status === SURVIVOR && payout > 0n) survivorsPaid++;
    let side = "-";
    if (!slot.spectatorMarket.equals(PublicKey.default)) {
      const market = await fetchPmAmmMarket(ctx.pmAmm, slot.spectatorMarket);
      const want = league.status === FINISHED && slot.status === SURVIVOR ? 1 : 2; // pm-AMM: 1 = YES, 2 = NO
      side = !market.resolved ? "unresolved" : market.winningSide === 1 ? "YES" : market.winningSide === 2 ? "NO" : `?${market.winningSide}`;
      if (!market.resolved || market.winningSide !== want) {
        failures.push(`slot ${index}'s market is ${side}, expected ${want === 1 ? "YES" : "NO"}`);
      }
    }
    log(
      `${String(index).padEnd(5)} ${(`${player.name} (${player.role})`).padEnd(18)} ${short(key).padEnd(11)} ${SLOT_STATUS[slot.status].padEnd(11)} ` +
        `${chips(slot.finalEquity).padStart(11)}   ${formatUsdc(payout).padStart(12)}   ${side}`,
    );
  }
  const idle = league.players[2]!;
  if (idle.status !== CUT) failures.push(`the idle player is ${SLOT_STATUS[idle.status]}, expected CUT`);
  if (survivorsPaid < 1) failures.push("no SURVIVOR was paid");
  log(`\ncreator fee ${formatUsdc(league.creatorFeeClaimed !== 0 ? creatorFeeOf(league) : 0n)} mUSDC`);
  if (league.creatorFeeClaimed === 0) failures.push("the creator fee was not claimed");

  // The sweep leaves nothing in the market authority: no SOL, no swap fees.
  const authoritySol = await sol(ctx, ctx.marketAuthority);
  const authorityFees = await tokenBalance(ctx.connection, ataOf(ctx.marketAuthority));
  log(`market authority after the sweep: ${formatSol(authoritySol)} SOL, ${formatUsdc(authorityFees)} mUSDC`);
  if (authoritySol !== 0n || authorityFees !== 0n) failures.push("the market authority still holds SOL or fees: the sweep did not run");

  if (base) {
    log(`\nSOL spent (all four wallets, rent of the new accounts included): ${formatSol(BigInt(base.sol) - BigInt(now.sol))}`);
    log("mUSDC by wallet (after the faucet -> now):");
    for (const [key, before] of Object.entries(base.usdc)) {
      const after = BigInt(now.usdc[key] ?? "0");
      log(`  ${short(key)}  ${formatUsdc(BigInt(before))} -> ${formatUsdc(after)}  (${formatUsdc(after - BigInt(before))})`);
    }
  }
  log(`\n${ctx.state.txs.length} transactions for this league; links are in ${path.relative(REPO_ROOT, STATE_PATH)}`);
  if (failures.length > 0) {
    log(`\nSMOKE FAILED:\n  - ${failures.join("\n  - ")}`);
    return false;
  }
  log("\nSMOKE OK");
  return true;
}

// ---------------------------------------------------------------------------
// Main

const { values: args } = parseArgs({
  options: {
    phase: { type: "string", default: "all" },
    "start-in": { type: "string", default: "600" },
    interval: { type: "string", default: "180" },
    checkpoints: { type: "string", default: "2" },
    new: { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});

const USAGE = `usage: npx tsx scripts/smoke.ts [--phase setup|preflight|race|finish|summary|all]
         [--start-in <secs>] [--interval <secs>] [--checkpoints <n>] [--new]

  setup      fund 3 players, create the league, join, create and seed the 2 spectator markets (no prices needed)
  preflight  fetch one Pyth Pro update and check it is under 5 s old (exit 2 if not)
  race       start the league, trade the first stage, a liquidation probe, the spectator's swap
  finish     checkpoints, claims, creator fee, settle the markets, sweep
  summary    print the summary table of the latest league, from the chain alone (sends nothing; exit 1 if it fails the checks)
  all        setup, race and finish in order (default)`;

const PHASES = ["setup", "preflight", "race", "finish", "summary", "all"] as const;
type Phase = (typeof PHASES)[number];

function positive(name: string, value: string | undefined): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Exit(1, `--${name} must be a positive integer`);
  return n;
}

async function buildContext(phase: Phase, createNew: boolean): Promise<Ctx> {
  const config = loadConfig();
  const connection = getConnection(config);
  const deployer = loadDeployer();
  const clock = new ChainClock(connection);

  let state = loadState();
  if (phase === "summary" && !state) throw new Exit(1, `no smoke league in ${path.relative(REPO_ROOT, STATE_PATH)}`);
  const fresh = phase !== "summary" && (createNew || !state || state.done.finish !== undefined);
  if (fresh && phase !== "setup" && phase !== "all") {
    throw new Exit(1, `no unfinished smoke league in ${path.relative(REPO_ROOT, STATE_PATH)}: run --phase setup first`);
  }
  if (fresh) {
    if (state) renameSync(STATE_PATH, path.join(KEYS_DIR, `smoke-state-${state.leagueId}.json`));
    const startIn = positive("start-in", args["start-in"]);
    const interval = positive("interval", args.interval);
    const checkpointCount = positive("checkpoints", args.checkpoints);
    // pm-AMM refuses a market that ends less than 300 s from now.
    if (startIn + interval * checkpointCount < 360) {
      throw new Exit(1, "the league must end at least 360 s from now (--start-in + --interval x --checkpoints), or pm-AMM refuses its markets");
    }
    const now = await clock.sync();
    state = {
      version: 1,
      leagueId: String(Math.floor(Date.now() / 1000)),
      league: "",
      startTs: now + startIn,
      intervalSecs: interval,
      numCheckpoints: checkpointCount,
      marketIds: {},
      txs: [],
      done: {},
    };
  }
  const resolved = state!;
  const league = leaguePda(deployer.publicKey, resolved.leagueId);
  resolved.league = league.toBase58();
  if (fresh) saveState(resolved);
  return {
    config,
    connection,
    program: getProgram(connection, deployer),
    pmAmm: getPmAmmProgram(connection, deployer),
    deployer,
    players: loadPlayers(),
    clock,
    state: resolved,
    league,
    marketAuthority: marketAuthorityPda(league),
  };
}

async function main(): Promise<number> {
  if (args.help) {
    log(USAGE);
    return 0;
  }
  const phase = args.phase as Phase;
  if (!PHASES.includes(phase)) throw new Exit(1, `--phase must be one of ${PHASES.join(", ")}`);
  const config = loadConfig();
  const connection = getConnection(config);

  if (phase === "preflight") {
    log("price check:");
    return (await proFresh()) ? 0 : 2;
  }

  if (phase === "summary") {
    const ctx = await buildContext(phase, false);
    log(`league #${ctx.state.leagueId} ${ctx.league.toBase58()}`);
    return (await summary(ctx)) ? 0 : 1;
  }

  // Race and `all` trade and run checkpoints; finish does too while a checkpoint is left.
  let needsPrices = phase === "race" || phase === "all";
  if (phase === "finish") {
    const state = loadState();
    if (!state || state.done.finish !== undefined) throw new Exit(1, "no unfinished smoke league: run --phase setup first");
    if (state.done.race === undefined) throw new Exit(1, "the race has not run for this league: run --phase race first");
    const deployer = loadDeployer();
    const league = await getProgram(connection, deployer).account.league.fetchNullable(leaguePda(deployer.publicKey, state.leagueId));
    needsPrices = league?.status === LIVE || league?.status === REGISTRATION;
  }
  // The first step, before any SOL or mUSDC is spent.
  if (needsPrices) await requireProPrices(phase === "finish" ? "the checkpoints" : "the race");

  const ctx = await buildContext(phase, args.new === true);
  const balance = await sol(ctx, ctx.deployer.publicKey);
  log(`deployer ${ctx.deployer.publicKey.toBase58()}: ${formatSol(balance)} SOL`);
  log(`program ${ctx.config.perpathonProgramId.toBase58()}, league #${ctx.state.leagueId} ${ctx.league.toBase58()}`);
  if (!(await connection.getAccountInfo(ctx.config.perpathonProgramId, "confirmed"))?.executable) {
    throw new Exit(1, `program ${ctx.config.perpathonProgramId.toBase58()} is not deployed on this cluster`);
  }

  if (phase === "setup" || phase === "all") await setup(ctx);
  if ((phase === "race" || phase === "finish") && ctx.state.done.setup === undefined) {
    throw new Exit(1, "the league is not set up yet: run --phase setup first");
  }
  if (phase === "race" || phase === "all") await race(ctx);
  if (phase === "finish" || phase === "all") {
    await finish(ctx);
    return (await summary(ctx)) ? 0 : 1;
  }
  const after = await sol(ctx, ctx.deployer.publicKey);
  log(`\ndeployer balance: ${formatSol(balance)} -> ${formatSol(after)} SOL`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    if (error instanceof Exit) {
      console.error(error.message);
      process.exitCode = error.code;
    } else {
      console.error(mask(error instanceof Error ? (error.stack ?? error.message) : String(error)));
      process.exitCode = 1;
    }
  },
);

// Not process.exit(): on Windows, Node 24 can abort with a libuv assertion
// (and exit code 127) when it exits while an HTTP connection is closing.
