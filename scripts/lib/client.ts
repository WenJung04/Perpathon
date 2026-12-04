// Shared client for the Perpathon scripts (smoke test now; the keeper and the
// backend routes of Plan 2 reuse it): config and IDL loading, the Anchor
// `Program`, PDA derivations, the pm-AMM accounts, the Pyth Pro price
// instructions (trade, liquidate, run_checkpoint) and a few transaction helpers.
//
// Needs `./scripts/build.sh` to have run once: the IDL and the types come from
// `target/idl/perpathon.json` and `target/types/perpathon.ts`.
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  AnchorProvider,
  BN,
  Program,
  Wallet,
  type Idl,
  type IdlAccounts,
} from "@anchor-lang/core";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import type { Perpathon } from "../../target/types/perpathon.ts";
import {
  ageSecs,
  ed25519IxFor,
  fetchProUpdate,
  loadDevnetConfig,
  loadEnv,
  markE6,
  MARKETS,
  mask,
  REPO_ROOT,
  type FeedPrice,
  type Market,
  type ProUpdate,
} from "./pyth.ts";

export { ageSecs, BN, ed25519IxFor, fetchProUpdate, markE6, mask, MARKETS };
export type { FeedPrice, Market, ProUpdate };
export type { Perpathon };

// ---------------------------------------------------------------------------
// Config

export type Config = {
  /** The RPC URL, including its api key: never print it unmasked. */
  rpcUrl: string;
  perpathonProgramId: PublicKey;
  pmAmmProgramId: PublicKey;
  /** The mUSDC mint: the buy-in token and the pm-AMM collateral. */
  mint: PublicKey;
  faucetUrl: string;
};

/** The PREDICT devnet faucet: 1,000 mUSDC per wallet per hour. */
const DEFAULT_FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";

let cachedConfig: Config | undefined;

/**
 * `config/devnet.json` plus `.env` (`HELIUS_RPC_URL`; `FAUCET_URL` overrides
 * the faucet). Environment variables that are already set win over `.env`.
 */
export function loadConfig(): Config {
  if (cachedConfig) return cachedConfig;
  loadEnv();
  const file = loadDevnetConfig();
  cachedConfig = {
    rpcUrl: process.env.HELIUS_RPC_URL || "https://api.devnet.solana.com",
    perpathonProgramId: new PublicKey(file.perpathonProgramId),
    pmAmmProgramId: new PublicKey(file.pmAmmProgramId),
    mint: new PublicKey(file.mint),
    faucetUrl: process.env.FAUCET_URL || DEFAULT_FAUCET_URL,
  };
  return cachedConfig;
}

export function getConnection(config: Config = loadConfig()): Connection {
  return new Connection(config.rpcUrl, "confirmed");
}

/** Reads a Solana CLI keypair file (a JSON array of 64 bytes). */
export function loadKeypair(keypairPath: string): Keypair {
  const bytes = JSON.parse(readFileSync(keypairPath, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(bytes));
}

/** The deploy / creator wallet: `KEYPAIR_PATH` from `.env`. */
export function loadDeployer(): Keypair {
  loadConfig();
  const keypairPath = process.env.KEYPAIR_PATH;
  if (!keypairPath) throw new Error("KEYPAIR_PATH is not set. Copy .env.example to .env and fill it in.");
  return loadKeypair(keypairPath);
}

// ---------------------------------------------------------------------------
// Programs

export type PerpathonProgram = Program<Perpathon>;
export type LeagueAccount = IdlAccounts<Perpathon>["league"];

function wrap(signer: Keypair | Wallet): Wallet {
  return signer instanceof Keypair ? new Wallet(signer) : signer;
}

/** The Perpathon program at the `perpathonProgramId` of `config/devnet.json`. */
export function getProgram(connection: Connection, wallet: Keypair | Wallet = Keypair.generate()): PerpathonProgram {
  const idl = JSON.parse(readFileSync(path.join(REPO_ROOT, "target", "idl", "perpathon.json"), "utf8")) as Perpathon;
  const provider = new AnchorProvider(connection, wrap(wallet), { commitment: "confirmed" });
  return new Program<Perpathon>({ ...idl, address: loadConfig().perpathonProgramId.toBase58() }, provider);
}

/** pm-AMM, untyped: only the accounts and instructions the scripts use. */
export function getPmAmmProgram(connection: Connection, wallet: Keypair | Wallet = Keypair.generate()): Program<Idl> {
  const idl = JSON.parse(readFileSync(path.join(REPO_ROOT, "idls", "pm_amm.json"), "utf8")) as Idl;
  const provider = new AnchorProvider(connection, wrap(wallet), { commitment: "confirmed" });
  return new Program({ ...idl, address: loadConfig().pmAmmProgramId.toBase58() }, provider);
}

// ---------------------------------------------------------------------------
// Perpathon PDAs and status names

export const LEAGUE_STATUS = ["REGISTRATION", "LIVE", "FINISHED", "CANCELLED"] as const;
export const SLOT_STATUS = ["EMPTY", "ALIVE", "LIQUIDATED", "CUT", "SURVIVOR"] as const;
export const [REGISTRATION, LIVE, FINISHED, CANCELLED] = [0, 1, 2, 3] as const;
export const [EMPTY, ALIVE, LIQUIDATED, CUT, SURVIVOR] = [0, 1, 2, 3, 4] as const;

/** Market indices of `trade`: SOL 0, BTC 1, ETH 2 (the program maps them to the Pro feed IDs 6, 1, 2). */
export const MARKET_INDEX: Record<Market, number> = { SOL: 0, BTC: 1, ETH: 2 };

export type U64 = BN | bigint | number | string;

function u64le(value: U64): Buffer {
  return new BN(value.toString()).toArrayLike(Buffer, "le", 8);
}

/** `["league", creator, league_id_le]` */
export function leaguePda(creator: PublicKey, leagueId: U64): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("league"), creator.toBuffer(), u64le(leagueId)],
    loadConfig().perpathonProgramId,
  )[0];
}

/** `["mkt_auth", league]`: the data-less PDA that owns the spectator markets. */
export function marketAuthorityPda(league: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("mkt_auth"), league.toBuffer()], loadConfig().perpathonProgramId)[0];
}

// ---------------------------------------------------------------------------
// Tokens

/** Associated token account of `owner` for `mint` (default mUSDC); `owner` may be a PDA. */
export function ataOf(owner: PublicKey, mint: PublicKey = loadConfig().mint): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, true);
}

/** Creates `owner`'s ATA for `mint` (default mUSDC) unless it exists. `payer` pays the rent. */
export function ensureAtaIx(payer: PublicKey, owner: PublicKey, mint: PublicKey = loadConfig().mint): TransactionInstruction {
  return createAssociatedTokenAccountIdempotentInstruction(payer, ataOf(owner, mint), owner, mint);
}

/** Balance of a token account in base units; 0 if it does not exist. */
export async function tokenBalance(connection: Connection, tokenAccount: PublicKey): Promise<bigint> {
  const info = await connection.getAccountInfo(tokenAccount, "confirmed");
  if (!info || info.data.length < 72) return 0n;
  return info.data.readBigUInt64LE(64);
}

/** mUSDC of `owner`, in base units (6 decimals). */
export function usdcBalance(connection: Connection, owner: PublicKey): Promise<bigint> {
  return tokenBalance(connection, ataOf(owner));
}

export function formatUsdc(baseUnits: bigint): string {
  const negative = baseUnits < 0n;
  const abs = negative ? -baseUnits : baseUnits;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${abs / 1_000_000n}${frac ? `.${frac}` : ""}`;
}

export function formatSol(lamports: number | bigint): string {
  return (Number(lamports) / 1e9).toFixed(4);
}

export type FaucetResult = { ok: boolean; signature?: string; amount?: number; error?: string };

/** Asks the PREDICT faucet for mUSDC. Throws with the faucet's message when it refuses. */
export async function requestFaucet(wallet: PublicKey, faucetUrl: string = loadConfig().faucetUrl): Promise<FaucetResult> {
  const response = await fetch(faucetUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: wallet.toBase58() }),
  });
  const text = await response.text();
  let body: FaucetResult;
  try {
    body = JSON.parse(text) as FaucetResult;
  } catch {
    throw new Error(`faucet answered HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  if (!response.ok || !body.ok) {
    throw new Error(`faucet refused ${wallet.toBase58()} (HTTP ${response.status}): ${body.error ?? text.slice(0, 200)}`);
  }
  return body;
}

// ---------------------------------------------------------------------------
// pm-AMM

/** Compute-unit limit for transactions that run pm-AMM (the first deposit needs ~630k). */
export const PM_AMM_CU_LIMIT = 1_400_000;

export function computeLimitIx(units: number): TransactionInstruction {
  return ComputeBudgetProgram.setComputeUnitLimit({ units });
}

/** Metaplex Token Metadata: pm-AMM creates the YES/NO token metadata of a market through it. */
export const TOKEN_METADATA_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

/** The accounts of pm-AMM market `marketId`, all derived from its id. */
export type MarketAccounts = {
  market: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  vault: PublicKey;
  yesMetadata: PublicKey;
  noMetadata: PublicKey;
};

export function pmAmmMarketAccounts(marketId: U64): MarketAccounts {
  const pm = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, loadConfig().pmAmmProgramId)[0];
  const metadata = (mint: PublicKey) =>
    PublicKey.findProgramAddressSync(
      [Buffer.from("metadata"), TOKEN_METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer()],
      TOKEN_METADATA_PROGRAM_ID,
    )[0];
  const market = pm(Buffer.from("market"), u64le(marketId));
  const yesMint = pm(Buffer.from("yes_mint"), market.toBuffer());
  const noMint = pm(Buffer.from("no_mint"), market.toBuffer());
  return {
    market,
    yesMint,
    noMint,
    vault: pm(Buffer.from("vault"), market.toBuffer()),
    yesMetadata: metadata(yesMint),
    noMetadata: metadata(noMint),
  };
}

/** The fields of a pm-AMM market the scripts read. `winningSide`: 0 unresolved, 1 YES, 2 NO. */
export type PmAmmMarket = { authority: PublicKey; endTs: BN; resolved: boolean; winningSide: number };

export async function fetchPmAmmMarket(pmAmm: Program<Idl>, market: PublicKey): Promise<PmAmmMarket> {
  const accounts = pmAmm.account as unknown as Record<string, { fetch(address: PublicKey): Promise<unknown> }>;
  return (await accounts.market!.fetch(market)) as PmAmmMarket;
}

/** `["lp", market, lp]` */
export function lpPositionPda(market: PublicKey, lp: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("lp"), market.toBuffer(), lp.toBuffer()],
    loadConfig().pmAmmProgramId,
  )[0];
}

/** pm-AMM's protocol DAO: gets half of the 2% swap fee, in mUSDC. */
export const PM_AMM_PROTOCOL_DAO = new PublicKey("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");

/** `deposit_liquidity`: `lp` puts `amount` mUSDC into market `marketId`. Its mUSDC ATA must exist. */
export async function depositLiquidityIx(
  pmAmm: Program<Idl>,
  lp: PublicKey,
  marketId: U64,
  amount: U64,
): Promise<TransactionInstruction> {
  const m = pmAmmMarketAccounts(marketId);
  return pmAmm.methods
    .depositLiquidity(new BN(amount.toString()))
    .accountsPartial({
      signer: lp,
      market: m.market,
      collateralMint: loadConfig().mint,
      vault: m.vault,
      userCollateral: ataOf(lp),
      lpPosition: lpPositionPda(m.market, lp),
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
}

export type SwapDirection = "usdcToYes" | "usdcToNo" | "yesToUsdc" | "noToUsdc" | "yesToNo" | "noToYes";

/**
 * `swap` on market `marketId`. Instructions before it create what pm-AMM
 * needs and does not create: the trader's YES and NO accounts, the DAO's
 * mUSDC account and the market authority's (it receives half of the fee).
 */
export async function swapIxs(
  pmAmm: Program<Idl>,
  trader: PublicKey,
  marketId: U64,
  marketAuthority: PublicKey,
  direction: SwapDirection,
  amountIn: U64,
  minOutput: U64 = 0,
): Promise<TransactionInstruction[]> {
  const m = pmAmmMarketAccounts(marketId);
  const swap = await pmAmm.methods
    .swap({ [direction]: {} }, new BN(amountIn.toString()), new BN(minOutput.toString()))
    .accountsPartial({
      signer: trader,
      market: m.market,
      collateralMint: loadConfig().mint,
      yesMint: m.yesMint,
      noMint: m.noMint,
      vault: m.vault,
      userCollateral: ataOf(trader),
      userYes: ataOf(trader, m.yesMint),
      userNo: ataOf(trader, m.noMint),
      daoUsdc: ataOf(PM_AMM_PROTOCOL_DAO),
      creatorUsdc: ataOf(marketAuthority),
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return [
    ensureAtaIx(trader, trader, m.yesMint),
    ensureAtaIx(trader, trader, m.noMint),
    ensureAtaIx(trader, PM_AMM_PROTOCOL_DAO),
    ensureAtaIx(trader, marketAuthority),
    swap,
  ];
}

// ---------------------------------------------------------------------------
// Transactions

/** Explorer link of a transaction (a custom-cluster link when the RPC is local). */
export function explorerTx(signature: string, config: Config = loadConfig()): string {
  const local = /^https?:\/\/(127\.0\.0\.1|localhost)/.test(config.rpcUrl);
  const cluster = local ? `custom&customUrl=${encodeURIComponent(config.rpcUrl)}` : "devnet";
  return `https://explorer.solana.com/tx/${signature}?cluster=${cluster}`;
}

/** What went wrong in a failed transaction: its message plus the tail of the program log. */
export function describeError(error: unknown): string {
  const e = error as { message?: string; logs?: string[]; transactionLogs?: string[] };
  const logs = e.logs ?? e.transactionLogs ?? [];
  const tail = logs.length > 0 ? `\n  ${logs.slice(-6).join("\n  ")}` : "";
  return mask(`${e.message ?? String(error)}${tail}`);
}

/**
 * Signs (`payer` first, then `extraSigners`), sends and confirms one
 * transaction. Returns the signature. A failure throws with the program log.
 */
export async function sendIxs(
  connection: Connection,
  payer: Keypair,
  instructions: TransactionInstruction[],
  extraSigners: Keypair[] = [],
): Promise<string> {
  const tx = new Transaction().add(...instructions);
  tx.feePayer = payer.publicKey;
  const latest = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = latest.blockhash;
  tx.sign(payer, ...extraSigners.filter((s) => !s.publicKey.equals(payer.publicKey)));
  let signature: string;
  try {
    signature = await connection.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
  } catch (error) {
    // A SendTransactionError has `logs` as a getter only: read it, never assign it.
    const e = error as { message?: string; logs?: string[]; getLogs?: (c: Connection) => Promise<string[]> };
    const logs = (await e.getLogs?.(connection).catch(() => undefined)) ?? e.logs;
    throw new Error(describeError({ message: e.message, logs }));
  }
  await confirmSignature(connection, signature, latest.lastValidBlockHeight);
  return signature;
}

/** Failed status reads in a row that `confirmSignature` puts up with. */
export const CONFIRM_MAX_READ_FAILURES = 5;

/**
 * Waits for `signature` to reach `confirmed` by asking for its status over
 * HTTP. (`connection.confirmTransaction` subscribes over a websocket that keeps
 * the Node process alive after the script is done.)
 *
 * The transaction is already broadcast, so a failed RPC read is not a failed
 * send: it is tried again, up to CONFIRM_MAX_READ_FAILURES in a row, and the
 * polling goes on until the blockhash expires. Throws if the transaction
 * failed, if its blockhash expired without it landing, or if its status cannot
 * be read (the message says so, and names the signature: it may have landed).
 */
export async function confirmSignature(
  connection: Pick<Connection, "getSignatureStatuses" | "getBlockHeight">,
  signature: string,
  lastValidBlockHeight: number,
  pollMs = 1_000,
): Promise<void> {
  let failures = 0;
  for (;;) {
    try {
      const status = (await connection.getSignatureStatuses([signature])).value[0];
      if (status?.err) throw new TransactionFailed(`transaction ${signature} failed: ${JSON.stringify(status.err)}`);
      if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return;
      if (!status && (await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) {
        throw new TransactionFailed(`transaction ${signature} expired: its blockhash is no longer valid and it did not land`);
      }
      failures = 0;
    } catch (error) {
      if (error instanceof TransactionFailed) throw error;
      if (++failures >= CONFIRM_MAX_READ_FAILURES) {
        throw new Error(
          `transaction ${signature} was sent, but its status cannot be read (${mask((error as Error).message)}): check it on the explorer`,
        );
      }
    }
    await sleep(pollMs);
  }
}

/** A definite answer about a transaction (it failed or expired), as opposed to an RPC read that did not work. */
class TransactionFailed extends Error {}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The cluster's clock (what the program sees), kept in step with the local one
 * between syncs. `waitUntil` sleeps until the cluster reaches a timestamp.
 */
export class ChainClock {
  private chain = 0;
  private local = 0;

  constructor(private readonly connection: Connection) {}

  async sync(): Promise<number> {
    const slot = await this.connection.getSlot("confirmed");
    const blockTime = await this.connection.getBlockTime(slot);
    this.chain = blockTime ?? (this.chain > 0 ? this.now() : Math.floor(Date.now() / 1000));
    this.local = Date.now();
    return this.chain;
  }

  now(): number {
    return this.chain + Math.floor((Date.now() - this.local) / 1000);
  }

  /**
   * Sleeps until the cluster clock reaches `ts`, then returns the time.
   * A wait can last minutes, so a failed RPC call while waiting is not fatal:
   * the local clock carries on and the next sync corrects it. Five failures in
   * a row throw.
   */
  async waitUntil(ts: number, label: string, onTick: (message: string) => void = console.log): Promise<number> {
    let now = await this.sync();
    let lastReport = 0;
    let failures = 0;
    while (now < ts) {
      if (Date.now() - lastReport >= 30_000 || ts - now <= 5) {
        onTick(`waiting for ${label}: ${ts - now}s left`);
        lastReport = Date.now();
      }
      await sleep(Math.min(Math.max((ts - now) * 1000, 1000), 5_000));
      try {
        now = await this.sync();
        failures = 0;
      } catch (error) {
        if (++failures >= 5) throw error;
        onTick(`waiting for ${label}: clock sync failed (${mask((error as Error).message)}), counting on the local clock`);
        now = this.now();
      }
    }
    return now;
  }
}

// ---------------------------------------------------------------------------
// Prices

/** An instruction that takes a Pro price, plus its signed message, ready to be sent. */
export type PriceIxs = TransactionInstruction[];

/**
 * `[ed25519 verify, programIx]` for a price-taking instruction.
 *
 * The program reads the verify instruction at `its own index - 1`, so the pair
 * must stay adjacent. `precedingIxs` is how many instructions come before the
 * pair in the transaction (a compute-budget instruction, say); the verify
 * instruction's offsets name the program instruction's index, which is
 * `precedingIxs + 1`. The message is the last argument of all three
 * instructions, so it starts at `data.length - message.length`.
 */
export function withVerifyIx(programIx: TransactionInstruction, message: Buffer, precedingIxs = 0): PriceIxs {
  const messageOffset = programIx.data.length - message.length;
  if (messageOffset < 8 || !programIx.data.subarray(messageOffset).equals(message)) {
    throw new Error("the instruction does not end with the price message");
  }
  return [ed25519IxFor(message, precedingIxs + 1, messageOffset), programIx];
}

type PriceArgs = {
  /** The Pro update to use; fetched now if omitted. */
  update?: ProUpdate;
  /** Instructions that will come before the returned pair in the transaction. */
  precedingIxs?: number;
};

/**
 * `trade`: `player` changes its `market` position by `sizeDelta` (base units
 * e6, negative to sell) at the price of the update. The price may be up to
 * 10 s old and 10 s behind the league's newest.
 */
export async function tradeIxs(
  program: PerpathonProgram,
  args: { player: PublicKey; league: PublicKey; market: Market; sizeDelta: U64 } & PriceArgs,
): Promise<PriceIxs> {
  const update = args.update ?? (await fetchProUpdate());
  const ix = await program.methods
    .trade(MARKET_INDEX[args.market], new BN(args.sizeDelta.toString()), update.message)
    .accountsPartial({ player: args.player, league: args.league })
    .instruction();
  return withVerifyIx(ix, update.message, args.precedingIxs);
}

/**
 * `liquidate` `slot`. The price must be at most 5 s old and not older than the
 * league's newest, so fetch it right before sending.
 */
export async function liquidateIxs(
  program: PerpathonProgram,
  args: { cranker: PublicKey; league: PublicKey; slot: number } & PriceArgs,
): Promise<PriceIxs> {
  const update = args.update ?? (await fetchProUpdate());
  const ix = await program.methods
    .liquidate(args.slot, update.message)
    .accountsPartial({ cranker: args.cranker, league: args.league })
    .instruction();
  return withVerifyIx(ix, update.message, args.precedingIxs);
}

/**
 * `run_checkpoint`. The price must be at most 5 s old, not older than the
 * league's newest, and stamped at or after the checkpoint's deadline: fetch it
 * after the deadline, e.g. `fetchProUpdate({ notBeforeSecs: deadline })`.
 */
export async function runCheckpointIxs(
  program: PerpathonProgram,
  args: { cranker: PublicKey; league: PublicKey } & PriceArgs,
): Promise<PriceIxs> {
  const update = args.update ?? (await fetchProUpdate());
  const ix = await program.methods
    .runCheckpoint(update.message)
    .accountsPartial({ cranker: args.cranker, league: args.league })
    .instruction();
  return withVerifyIx(ix, update.message, args.precedingIxs);
}

/** A rejected price: `StalePrice` (6000) from the program. */
export const STALE_PRICE = /StalePrice|custom program error: 0x1770|"Custom":6000/;

export type SendPricedOptions = {
  /** How many times to fetch a fresh update and send again when the error matches `retryOn`. Default 3 (a trade uses 1). */
  retries?: number;
  /** Errors worth a fresh price and another try. Default: `StalePrice`. */
  retryOn?: RegExp;
  /** Fetches the update for each attempt. Default: `fetchProUpdate()`. */
  fetchUpdate?: () => Promise<ProUpdate>;
  /** Instructions sent before the pair, e.g. compute-budget ones. */
  before?: TransactionInstruction[];
  extraSigners?: Keypair[];
  /** Called before each retry. */
  onRetry?: (attempt: number, reason: string) => void;
};

/**
 * Fetches a fresh Pro update, builds the transaction with `build`, sends it,
 * and on a rejected price fetches again and retries. A price goes stale in
 * seconds, so the update is fetched right before each send, never reused.
 *
 * `build` gets the update and the number of instructions before its pair, and
 * returns `[ed25519, programIx]` (see `tradeIxs` and friends, which take both).
 * Returns the signature and the update that went through.
 */
export async function sendPriced(
  connection: Connection,
  payer: Keypair,
  build: (update: ProUpdate, precedingIxs: number) => Promise<PriceIxs>,
  options: SendPricedOptions = {},
): Promise<{ signature: string; update: ProUpdate }> {
  const { retries = 3, retryOn = STALE_PRICE, fetchUpdate = fetchProUpdate, before = [] } = options;
  for (let attempt = 0; ; attempt++) {
    const update = await fetchUpdate();
    const pair = await build(update, before.length);
    try {
      const signature = await sendIxs(connection, payer, [...before, ...pair], options.extraSigners);
      return { signature, update };
    } catch (error) {
      const text = (error as Error).message;
      if (attempt >= retries || !retryOn.test(text)) throw error;
      options.onRetry?.(attempt + 1, text.split("\n")[0] ?? text);
    }
  }
}
