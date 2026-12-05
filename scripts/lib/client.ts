// Node wrapper of the shared Perpathon client for the scripts (the smoke test now; the keeper of Plan 2
// reuses it). The instruction builders, PDAs, account decoding, IDLs and constants live in the
// browser-safe `@perpathon/client`; this file re-exports them and adds what only Node has: config and
// `.env` loading, keypair files, the faucet call, the cluster clock and sending transactions.
import { readFileSync } from "node:fs";
import {
  MINT,
  PM_AMM_PROGRAM_ID,
  PROGRAM_ID,
  STALE_PRICE,
  type PriceIxs,
  type ProUpdate,
} from "@perpathon/client";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { fetchProUpdate, loadDevnetConfig, loadEnv, mask } from "./pyth.ts";

export { BN } from "@anchor-lang/core";
export * from "@perpathon/client";
export { ageSecs, fetchProUpdate, loadDevnetConfig, loadEnv, mask, REPO_ROOT } from "./pyth.ts";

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
 *
 * The instruction builders of `@perpathon/client` use the addresses it was built with, so the file must
 * name the same ones: a mismatch is an error, not a silent wrong address.
 */
export function loadConfig(): Config {
  if (cachedConfig) return cachedConfig;
  loadEnv();
  const file = loadDevnetConfig();
  const config: Config = {
    rpcUrl: process.env.HELIUS_RPC_URL || "https://api.devnet.solana.com",
    perpathonProgramId: new PublicKey(file.perpathonProgramId),
    pmAmmProgramId: new PublicKey(file.pmAmmProgramId),
    mint: new PublicKey(file.mint),
    faucetUrl: process.env.FAUCET_URL || DEFAULT_FAUCET_URL,
  };
  for (const [name, fromFile, fromPackage] of [
    ["perpathonProgramId", config.perpathonProgramId, PROGRAM_ID],
    ["pmAmmProgramId", config.pmAmmProgramId, PM_AMM_PROGRAM_ID],
    ["mint", config.mint, MINT],
  ] as const) {
    if (!fromFile.equals(fromPackage)) {
      throw new Error(`config/devnet.json ${name} is ${fromFile.toBase58()}, but @perpathon/client is built for ${fromPackage.toBase58()}`);
    }
  }
  cachedConfig = config;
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
// Faucet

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
 * Everything a failed send says, for matching: the message plus the whole program log when the error carries it
 * (the message keeps only the last lines of the log, and the program that failed first may be above them, so the log comes first).
 * Not for printing: it is long and unmasked.
 */
export function failureText(error: unknown): string {
  const e = error as { message?: string; logs?: unknown } | null;
  const logs = Array.isArray(e?.logs) ? (e.logs as unknown[]).filter((l): l is string => typeof l === "string") : [];
  return [...logs, e?.message ?? String(error)].join("\n");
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
    // The message keeps the tail of the log only; the whole log rides along for `failureText`.
    throw Object.assign(new Error(describeError({ message: e.message, logs })), { logs: logs ?? [] });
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
// Priced transactions

export type SendPricedOptions = {
  /** How many times to fetch a fresh update and send again when the error matches `retryOn`. Default 3 (a trade uses 1). */
  retries?: number;
  /**
   * Errors worth a fresh price and another try, as a pattern or a test of `failureText`. Default: `StalePrice`.
   * Error codes of several programs collide, so a caller that can tell programs apart passes a test.
   */
  retryOn?: RegExp | ((text: string) => boolean);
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
  build: (update: ProUpdate, precedingIxs: number) => PriceIxs | Promise<PriceIxs>,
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
      const text = failureText(error);
      if (attempt >= retries || !(typeof retryOn === "function" ? retryOn(text) : retryOn.test(text))) throw error;
      options.onRetry?.(attempt + 1, (error as Error).message.split("\n")[0] ?? text);
    }
  }
}
