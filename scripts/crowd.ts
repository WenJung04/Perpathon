// A crowded test race on devnet: the deploy wallet creates a league, up to nine bot runners join (some early,
// some just before the start, so a human who joins in between still lands in the first eight slots, which are
// the ones the keeper gives a survival market), and the bots trade every stage so the checkpoints have
// something to cut. Run the keeper next to it (scripts/keeper.ts --league <pk> --send).
//
//   npx tsx scripts/crowd.ts --phase create [--start-in 420] [--interval 600] [--checkpoints 3] [--budget-sol 0.32]
//   npx tsx scripts/crowd.ts --phase join     fund the bots, then the early ones join
//   npx tsx scripts/crowd.ts --phase late     the rest of the bots join
//   npx tsx scripts/crowd.ts --phase trade    every alive trading bot fills the stage's notional (needs Pyth prices)
//   npx tsx scripts/crowd.ts --phase table    what the chain says about every slot (sends nothing)
//
// State (league, times) is in .keys/crowd-state.json; the bots' keys are .keys/crowd-bot-<n>.json. Never print them.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import {
  ALIVE,
  ataOf,
  BN,
  ChainClock,
  computeLimitIx,
  createLeagueIx,
  describeError,
  ensureAtaIx,
  explorerTx,
  formatSol,
  formatUsdc,
  getConnection,
  getProgram,
  joinIx,
  LEAGUE_STATUS,
  leaguePda,
  loadConfig,
  loadDeployer,
  loadKeypair,
  marksE6,
  mask,
  REPO_ROOT,
  requestFaucet,
  sendIxs,
  sendPriced,
  SLOT_STATUS,
  sleep,
  tradeIxs,
  usdcBalance,
  type Market,
} from "./lib/client.ts";

const KEYS_DIR = process.env.SMOKE_KEYS_DIR ?? path.join(REPO_ROOT, ".keys");
const STATE_PATH = path.join(KEYS_DIR, "crowd-state.json");

const BUY_IN = 10_000_000n; // 10 mUSDC
const BOT_SOL = BigInt(0.05 * LAMPORTS_PER_SOL);
const BOT_USDC_NEEDED = 15_000_000n;
// The keeper seeds each of up to 8 markets with 50 mUSDC from the deploy wallet.
const DEPLOYER_USDC_NEEDED = 450_000_000n;
const ACTIVE_NOTIONAL_E6 = 10_000_000_000n; // a stage counts as active at 10,000 chips of notional
const TRADE_NOTIONAL_E6 = 10_500_000_000n; // trade 5% over, to be sure of it
const LEAGUE_DEFAULTS = { cutBps: 2_500, maxLeverage: 20, maintBps: 500, creatorFeeBps: 500 };

/** What each bot does every stage. The idle ones are cut at the first checkpoint. */
const ROLES: { role: string; market: Market | null; side: bigint }[] = [
  { role: "long SOL", market: "SOL", side: 1n },
  { role: "short BTC", market: "BTC", side: -1n },
  { role: "idle", market: null, side: 0n },
  { role: "long ETH", market: "ETH", side: 1n },
  { role: "short SOL", market: "SOL", side: -1n },
  { role: "idle", market: null, side: 0n },
  { role: "long BTC", market: "BTC", side: 1n },
  { role: "short ETH", market: "ETH", side: -1n },
  { role: "long SOL", market: "SOL", side: 1n },
];

type State = { leagueId: string; league: string; startTs: number; interval: number; checkpoints: number; bots: number; early: number };

const log = (message: string) => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${message}`);
const short = (key: PublicKey | string) => `${key.toString().slice(0, 4)}..${key.toString().slice(-4)}`;

const { values: args } = parseArgs({
  options: {
    phase: { type: "string" },
    bots: { type: "string", default: "9" },
    early: { type: "string", default: "5" },
    "start-in": { type: "string", default: "420" },
    interval: { type: "string", default: "600" },
    checkpoints: { type: "string", default: "3" },
    "budget-sol": { type: "string", default: "0.32" },
    stage: { type: "string", default: "stage" },
  },
});

function loadState(): State {
  if (!existsSync(STATE_PATH)) throw new Error("no crowd league yet: run --phase create first");
  return JSON.parse(readFileSync(STATE_PATH, "utf8")) as State;
}

function botKeys(count: number): Keypair[] {
  mkdirSync(KEYS_DIR, { recursive: true });
  return Array.from({ length: count }, (_, i) => {
    const file = path.join(KEYS_DIR, `crowd-bot-${i + 1}.json`);
    if (!existsSync(file)) writeFileSync(file, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
    return loadKeypair(file);
  });
}

const config = loadConfig();
const connection = getConnection(config);
const deployer = loadDeployer();
const clock = new ChainClock(connection);
const program = getProgram(connection, deployer);

async function send(label: string, payer: Keypair, instructions: TransactionInstruction[]): Promise<void> {
  try {
    const signature = await sendIxs(connection, payer, instructions);
    log(`${label}: ${explorerTx(signature, config)}`);
  } catch (error) {
    throw new Error(`${label} failed: ${describeError(error)}`);
  }
}

const leagueOf = (state: State) => program.account.league.fetch(new PublicKey(state.league));

async function create(): Promise<void> {
  const startIn = Number(args["start-in"]);
  const interval = Number(args.interval);
  const checkpoints = Number(args.checkpoints);
  if (startIn + interval * checkpoints < 360) throw new Error("the league must end at least 360 s from now, or pm-AMM refuses its markets");
  const now = await clock.sync();
  const bots = Math.min(Number(args.bots), ROLES.length);
  const state: State = {
    leagueId: String(Math.floor(Date.now() / 1000)),
    league: "",
    startTs: now + startIn,
    interval,
    checkpoints,
    bots,
    early: Math.min(Number(args.early), bots),
  };
  const league = leaguePda(deployer.publicKey, state.leagueId);
  state.league = league.toBase58();
  const params = {
    leagueId: new BN(state.leagueId),
    buyIn: new BN(BUY_IN.toString()),
    startTs: new BN(state.startTs),
    checkpointInterval: new BN(interval),
    numCheckpoints: checkpoints,
    ...LEAGUE_DEFAULTS,
    marketBudgetLamports: new BN(Math.round(Number(args["budget-sol"]) * LAMPORTS_PER_SOL)),
  };
  await send(`create_league #${state.leagueId}`, deployer, [computeLimitIx(300_000), createLeagueIx({ creator: deployer.publicKey, params })]);
  mkdirSync(KEYS_DIR, { recursive: true });
  writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
  log(`league ${state.league}`);
  log(`starts ${new Date(state.startTs * 1000).toTimeString().slice(0, 8)}, ${checkpoints} checkpoints every ${interval}s, ends ${new Date((state.startTs + interval * checkpoints) * 1000).toTimeString().slice(0, 8)}`);
}

async function topUpUsdc(name: string, key: PublicKey, needed: bigint): Promise<void> {
  let balance = await usdcBalance(connection, key);
  if (balance >= needed) return;
  try {
    const result = await requestFaucet(key, config.faucetUrl);
    log(`faucet -> ${name}: ${result.amount ?? "?"} mUSDC`);
  } catch (error) {
    log(`faucet for ${name}: ${mask((error as Error).message)}`);
  }
  for (let i = 0; i < 30 && balance < needed; i++) {
    await sleep(2_000);
    balance = await usdcBalance(connection, key);
  }
  if (balance < needed) throw new Error(`${name} has ${formatUsdc(balance)} mUSDC, needs ${formatUsdc(needed)}`);
}

async function fund(bots: Keypair[]): Promise<void> {
  const payer = deployer.publicKey;
  if ((await connection.getAccountInfo(ataOf(payer), "confirmed")) === null) await send("deployer mUSDC account", deployer, [ensureAtaIx(payer, payer)]);
  await topUpUsdc("deployer", payer, DEPLOYER_USDC_NEEDED);
  for (let from = 0; from < bots.length; from += 3) {
    const instructions: TransactionInstruction[] = [];
    for (const bot of bots.slice(from, from + 3)) {
      const lamports = BigInt(await connection.getBalance(bot.publicKey, "confirmed"));
      if (lamports < BOT_SOL - 5_000_000n) instructions.push(SystemProgram.transfer({ fromPubkey: payer, toPubkey: bot.publicKey, lamports: BOT_SOL - lamports }));
      if ((await connection.getAccountInfo(ataOf(bot.publicKey), "confirmed")) === null) instructions.push(ensureAtaIx(payer, bot.publicKey));
    }
    if (instructions.length > 0) await send(`fund bots ${from + 1}-${Math.min(from + 3, bots.length)}`, deployer, instructions);
  }
  for (const [i, bot] of bots.entries()) await topUpUsdc(`bot ${i + 1}`, bot.publicKey, BOT_USDC_NEEDED);
  log(`deployer holds ${formatUsdc(await usdcBalance(connection, payer))} mUSDC and ${formatSol(BigInt(await connection.getBalance(payer, "confirmed")))} SOL`);
}

async function joinBots(state: State, bots: Keypair[], range: [number, number]): Promise<void> {
  for (let i = range[0]; i < range[1]; i++) {
    const bot = bots[i]!;
    const league = await leagueOf(state);
    if (league.players.slice(0, league.playerCount).some((s) => s.owner.equals(bot.publicKey))) continue;
    await send(`bot ${i + 1} (${ROLES[i]!.role}) joins`, bot, [joinIx({ player: bot.publicKey, league: new PublicKey(state.league) })]);
  }
}

function sizeFor(notionalE6: bigint, mark: bigint): bigint {
  return (notionalE6 * 1_000_000n + mark - 1n) / mark;
}

async function trade(state: State, bots: Keypair[]): Promise<void> {
  const league = await leagueOf(state);
  const address = new PublicKey(state.league);
  for (const [i, bot] of bots.entries()) {
    const plan = ROLES[i]!;
    if (plan.market === null) continue;
    const index = league.players.slice(0, league.playerCount).findIndex((s) => s.owner.equals(bot.publicKey));
    if (index < 0) continue;
    const slot = league.players[index]!;
    const name = `${args.stage}: bot ${i + 1} (${plan.role}, slot ${index})`;
    if (slot.status !== ALIVE) {
      log(`${name}: ${SLOT_STATUS[slot.status]}, no trade`);
      continue;
    }
    if (BigInt(slot.stageNotional.toString()) >= ACTIVE_NOTIONAL_E6) {
      log(`${name}: already traded this stage`);
      continue;
    }
    try {
      const market = plan.market;
      const { signature } = await sendPriced(
        connection,
        bot,
        (update, precedingIxs) =>
          tradeIxs(update, {
            player: bot.publicKey,
            league: address,
            market,
            sizeDelta: sizeFor(TRADE_NOTIONAL_E6, marksE6(update)[market]) * plan.side,
            precedingIxs,
          }),
        { retries: 2 },
      );
      log(`${name}: ${explorerTx(signature, config)}`);
    } catch (error) {
      log(`${name}: FAILED ${describeError(error).split("\n")[0]}`);
    }
  }
}

async function table(state: State, bots: Keypair[]): Promise<void> {
  const league = await leagueOf(state);
  log(`${LEAGUE_STATUS[league.status]}, checkpoints ${league.checkpointsDone}/${league.numCheckpoints}, players ${league.playerCount}, pot ${formatUsdc(BigInt(league.pot.toString()))} mUSDC`);
  for (let i = 0; i < league.playerCount; i++) {
    const slot = league.players[i]!;
    const botIndex = bots.findIndex((b) => b.publicKey.equals(slot.owner));
    const who = botIndex >= 0 ? `bot ${botIndex + 1} (${ROLES[botIndex]!.role})` : "NOT A BOT (you?)";
    const market = slot.spectatorMarket.equals(PublicKey.default) ? "no market" : "has market";
    const final = (Number(slot.finalEquity.toString()) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
    log(`slot ${String(i).padEnd(2)} ${short(slot.owner)} ${SLOT_STATUS[slot.status].padEnd(9)} final ${final.padStart(10)}  ${market.padEnd(10)} ${who}`);
  }
}

async function main(): Promise<void> {
  const phase = args.phase;
  if (phase === "create") return create();
  const state = loadState();
  const bots = botKeys(state.bots);
  if (phase === "join") {
    await fund(bots);
    return joinBots(state, bots, [0, state.early]);
  }
  if (phase === "late") return joinBots(state, bots, [state.early, state.bots]);
  if (phase === "trade") return trade(state, bots);
  if (phase === "table") return table(state, bots);
  throw new Error("--phase must be create, join, late, trade or table");
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(mask(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  },
);
