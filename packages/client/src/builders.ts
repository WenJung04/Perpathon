// Instruction builders of Perpathon: pure and synchronous. They need no `Program`, no connection and no
// wallet: the accounts and the data come from the committed IDL, so the same code builds a transaction
// in a browser, in an API route and in a script.
//
// Accounts that the IDL pins (the Pro program, the sysvars, the token and system programs, pm-AMM)
// are filled from the IDL; the rest is derived here from the few the caller names.
import { BN, BorshInstructionCoder, convertIdlToCamelCase, type Idl } from "@anchor-lang/core";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { ComputeBudgetProgram, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { ed25519IxFor, withVerifyIx, type PriceIxs } from "./ed25519.ts";
import perpathonIdl from "./idl/perpathon.json" with { type: "json" };
import { ataOf, leaguePda, marketAuthorityPda, MINT, pmAmmMarketAccounts, PROGRAM_ID } from "./pda.ts";
import { MARKET_INDEX, messageBytes, type Market, type ProUpdate, type U64 } from "./types.ts";

export { ed25519IxFor, withVerifyIx };
export type { PriceIxs };

const bn = (value: U64): BN => new BN(value.toString());

/**
 * A builder of instructions of the program `rawIdl` describes, at `programId`. `accounts` are keyed by the
 * camelCase account names of the IDL; a pinned account may be left out, an optional one may be `null`.
 * The IDL is converted on the first call, not when the module loads.
 */
export function makeIxBuilder(rawIdl: unknown, programId: PublicKey) {
  let loaded: { idl: Idl; coder: BorshInstructionCoder } | undefined;
  return function build(name: string, args: Record<string, unknown>, accounts: Record<string, PublicKey | null>): TransactionInstruction {
    if (!loaded) {
      const idl = convertIdlToCamelCase(rawIdl as Idl);
      loaded = { idl, coder: new BorshInstructionCoder(idl) };
    }
    const definition = loaded.idl.instructions.find((i) => i.name === name);
    if (!definition) throw new Error(`the IDL has no instruction ${name}`);
    const names = new Set(definition.accounts.map((a) => a.name));
    for (const given of Object.keys(accounts)) {
      if (!names.has(given)) throw new Error(`${name}: the IDL has no account ${given}`);
    }
    const keys = definition.accounts.map((item) => {
      if ("accounts" in item) throw new Error(`${name}: account groups are not supported`);
      const account = item as { name: string; signer?: boolean; writable?: boolean; optional?: boolean; address?: string };
      const given = accounts[account.name];
      if (given === null) {
        // An omitted optional account is the program's own ID, as Anchor does it.
        if (!account.optional) throw new Error(`${name}: account ${account.name} is not optional`);
        return { pubkey: programId, isSigner: false, isWritable: false };
      }
      const pubkey = given ?? (account.address ? new PublicKey(account.address) : undefined);
      if (!pubkey) throw new Error(`${name}: missing account ${account.name}`);
      return { pubkey, isSigner: !!account.signer, isWritable: !!account.writable };
    });
    return new TransactionInstruction({ programId, keys, data: loaded.coder.encode(name, args) });
  };
}

const perpathon = makeIxBuilder(perpathonIdl, PROGRAM_ID);

// ---------------------------------------------------------------------------
// Tokens and compute budget

/** Creates `owner`'s ATA for `mint` (default mUSDC) unless it exists. `payer` pays the rent. */
export function ensureAtaIx(payer: PublicKey, owner: PublicKey, mint: PublicKey = MINT): TransactionInstruction {
  return createAssociatedTokenAccountIdempotentInstruction(payer, ataOf(owner, mint), owner, mint);
}

/** Compute-unit limit for transactions that run pm-AMM (the first deposit needs ~630k). */
export const PM_AMM_CU_LIMIT = 1_400_000;

export function computeLimitIx(units: number): TransactionInstruction {
  return ComputeBudgetProgram.setComputeUnitLimit({ units });
}

// ---------------------------------------------------------------------------
// League lifecycle

export type CreateLeagueParams = {
  /** Any u64; the league's address derives from it and the creator. */
  leagueId: U64;
  /** Buy-in in mUSDC base units. */
  buyIn: U64;
  /** Unix seconds. */
  startTs: U64;
  /** Seconds between checkpoints. */
  checkpointInterval: U64;
  numCheckpoints: number;
  cutBps: number;
  maxLeverage: number;
  maintBps: number;
  creatorFeeBps: number;
  /** SOL (lamports) the league's market authority holds for creating spectator markets. */
  marketBudgetLamports: U64;
};

/** `create_league`. Needs about 300k compute units: put `computeLimitIx(300_000)` before it. */
export function createLeagueIx(args: { creator: PublicKey; params: CreateLeagueParams }): TransactionInstruction {
  const { creator, params } = args;
  const league = leaguePda(creator, params.leagueId);
  return perpathon(
    "createLeague",
    {
      params: {
        leagueId: bn(params.leagueId),
        buyIn: bn(params.buyIn),
        startTs: bn(params.startTs),
        checkpointInterval: bn(params.checkpointInterval),
        numCheckpoints: params.numCheckpoints,
        cutBps: params.cutBps,
        maxLeverage: params.maxLeverage,
        maintBps: params.maintBps,
        creatorFeeBps: params.creatorFeeBps,
        marketBudgetLamports: bn(params.marketBudgetLamports),
      },
    },
    { creator, league, marketAuthority: marketAuthorityPda(league), mint: MINT, vault: ataOf(league) },
  );
}

/** `join_league`: `player` pays the buy-in from its mUSDC account. */
export function joinIx(args: { player: PublicKey; league: PublicKey }): TransactionInstruction {
  const { player, league } = args;
  return perpathon("joinLeague", {}, { player, league, mint: MINT, playerToken: ataOf(player), vault: ataOf(league) });
}

/** `start_league`: anyone may send it once the start time has passed. */
export function startLeagueIx(args: { league: PublicKey }): TransactionInstruction {
  return perpathon("startLeague", {}, { league: args.league });
}

/** `claim`: pays `player` their share of a finished league, or refunds the buy-in of a cancelled one. */
export function claimIx(args: { player: PublicKey; league: PublicKey }): TransactionInstruction {
  const { player, league } = args;
  return perpathon("claim", {}, { player, league, mint: MINT, vault: ataOf(league), playerToken: ataOf(player) });
}

/** `claim_creator_fee`: pays the creator their fee of a finished league. */
export function claimCreatorFeeIx(args: { creator: PublicKey; league: PublicKey }): TransactionInstruction {
  const { creator, league } = args;
  return perpathon("claimCreatorFee", {}, { creator, league, mint: MINT, vault: ataOf(league), creatorToken: ataOf(creator) });
}

// ---------------------------------------------------------------------------
// Spectator markets

/** `create_spectator_market` for `slot`, as pm-AMM market `marketId`. Needs `computeLimitIx(PM_AMM_CU_LIMIT)` before it. */
export function createSpectatorMarketIx(args: {
  creator: PublicKey;
  league: PublicKey;
  slot: number;
  marketId: U64;
  initialPriceBps: number;
}): TransactionInstruction {
  const { creator, league, slot, marketId, initialPriceBps } = args;
  const m = pmAmmMarketAccounts(marketId);
  return perpathon(
    "createSpectatorMarket",
    { slot, marketId: bn(marketId), initialPriceBps },
    {
      creator,
      league,
      marketAuthority: marketAuthorityPda(league),
      market: m.market,
      collateralMint: MINT,
      yesMint: m.yesMint,
      noMint: m.noMint,
      pmVault: m.vault,
      yesMetadata: m.yesMetadata,
      noMetadata: m.noMetadata,
    },
  );
}

/** `resolve_spectator_market` for `slot`'s market `marketId`, once it has ended. Needs `computeLimitIx(PM_AMM_CU_LIMIT)` before it. */
export function resolveSpectatorMarketIx(args: {
  cranker: PublicKey;
  league: PublicKey;
  slot: number;
  marketId: U64;
}): TransactionInstruction {
  const { cranker, league, slot, marketId } = args;
  return perpathon(
    "resolveSpectatorMarket",
    { slot },
    { cranker, league, marketAuthority: marketAuthorityPda(league), market: pmAmmMarketAccounts(marketId).market },
  );
}

/**
 * `sweep_market_authority`: the creator takes back the market authority's SOL and swap fees.
 * `hasSource` is whether the authority's mUSDC account exists (it does once a market has been swapped in).
 */
export function sweepIx(args: { creator: PublicKey; league: PublicKey; hasSource: boolean }): TransactionInstruction {
  const { creator, league, hasSource } = args;
  const authority = marketAuthorityPda(league);
  return perpathon(
    "sweepMarketAuthority",
    {},
    {
      creator,
      league,
      marketAuthority: authority,
      mint: MINT,
      source: hasSource ? ataOf(authority) : null,
      creatorToken: ataOf(creator),
    },
  );
}

// ---------------------------------------------------------------------------
// Prices

/** A rejected price: `StalePrice` (6000) from the program. */
export const STALE_PRICE = /StalePrice|custom program error: 0x1770|"Custom":6000/;

/** What the price-taking builders share. */
type PriceArgs = {
  /** Instructions that will come before the returned pair in the transaction (a compute-budget one, say). */
  precedingIxs?: number;
};

/**
 * `[ed25519 verify, trade]`: `player` changes its `market` position by `sizeDelta` (base units e6,
 * negative to sell) at the price of `update`. The price may be up to 10 s old and 10 s behind the league's newest.
 */
export function tradeIxs(
  update: ProUpdate,
  args: { player: PublicKey; league: PublicKey; market: Market; sizeDelta: U64 } & PriceArgs,
): PriceIxs {
  const message = messageBytes(update);
  const ix = perpathon(
    "trade",
    { marketIndex: MARKET_INDEX[args.market], sizeDelta: bn(args.sizeDelta), priceMessage: message },
    { player: args.player, league: args.league },
  );
  return withVerifyIx(ix, message, args.precedingIxs);
}

/**
 * `[ed25519 verify, liquidate]` for `slot`. The price must be at most 5 s old and not older than the
 * league's newest, so fetch it right before sending.
 */
export function liquidateIxs(update: ProUpdate, args: { cranker: PublicKey; league: PublicKey; slot: number } & PriceArgs): PriceIxs {
  const message = messageBytes(update);
  const ix = perpathon("liquidate", { slot: args.slot, priceMessage: message }, { cranker: args.cranker, league: args.league });
  return withVerifyIx(ix, message, args.precedingIxs);
}

/**
 * `[ed25519 verify, run_checkpoint]`. The price must be at most 5 s old, not older than the league's
 * newest, and stamped at or after the checkpoint's deadline: fetch it after the deadline with
 * `notBeforeUs` set to the deadline in microseconds.
 */
export function runCheckpointIxs(update: ProUpdate, args: { cranker: PublicKey; league: PublicKey } & PriceArgs): PriceIxs {
  const message = messageBytes(update);
  const ix = perpathon("runCheckpoint", { priceMessage: message }, { cranker: args.cranker, league: args.league });
  return withVerifyIx(ix, message, args.precedingIxs);
}
