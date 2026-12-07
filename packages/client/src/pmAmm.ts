// pm-AMM, the AMM behind the spectator markets: the Program from its committed IDL, a few account
// reads and the three instructions the website uses (deposit_liquidity, swap, claim_winnings).
import { AnchorProvider, BN, Program, type Idl } from "@anchor-lang/core";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, type Connection, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { walletOf, type WalletLike } from "./accounts.ts";
import { ensureAtaIx, makeIxBuilder } from "./builders.ts";
import pmAmmIdl from "./idl/pm_amm.json" with { type: "json" };
import { ataOf, lpPositionPda, MINT, PM_AMM_PROGRAM_ID, PM_AMM_PROTOCOL_DAO, pmAmmMarketAccounts } from "./pda.ts";
import type { U64 } from "./types.ts";

/** pm-AMM, untyped: only the accounts and instructions Perpathon uses are wrapped below. */
export function getPmAmmProgram(connection: Connection, wallet: Keypair | WalletLike = Keypair.generate()): Program<Idl> {
  const provider = new AnchorProvider(connection, walletOf(wallet), { commitment: "confirmed" });
  return new Program(pmAmmIdl as unknown as Idl, provider);
}

/** The fields of a pm-AMM market that Perpathon reads. `winningSide`: 0 unresolved, 1 YES, 2 NO. */
export type PmAmmMarket = { authority: PublicKey; endTs: BN; resolved: boolean; winningSide: number };

export async function fetchPmAmmMarket(pmAmm: Program<Idl>, market: PublicKey): Promise<PmAmmMarket> {
  const accounts = pmAmm.account as unknown as Record<string, { fetch(address: PublicKey): Promise<unknown> }>;
  return (await accounts.market!.fetch(market)) as PmAmmMarket;
}

const pmAmmIx = makeIxBuilder(pmAmmIdl, PM_AMM_PROGRAM_ID);
const bn = (value: U64): BN => new BN(value.toString());

/** `deposit_liquidity`: `lp` puts `amount` mUSDC into market `marketId`. Its mUSDC ATA must exist. */
export function depositLiquidityIx(args: { lp: PublicKey; marketId: U64; amount: U64 }): TransactionInstruction {
  const m = pmAmmMarketAccounts(args.marketId);
  return pmAmmIx(
    "depositLiquidity",
    { amount: bn(args.amount) },
    {
      signer: args.lp,
      market: m.market,
      collateralMint: MINT,
      vault: m.vault,
      userCollateral: ataOf(args.lp),
      lpPosition: lpPositionPda(m.market, args.lp),
      tokenProgram: TOKEN_PROGRAM_ID,
    },
  );
}

export type SwapDirection = "usdcToYes" | "usdcToNo" | "yesToUsdc" | "noToUsdc" | "yesToNo" | "noToYes";

/**
 * `swap` on market `marketId`. Instructions before it create what pm-AMM needs and does not create: the
 * trader's YES and NO accounts, the DAO's mUSDC account and the market authority's (it receives half of
 * the fee). `marketAuthority` is `marketAuthorityPda(league)`. Send it with `computeLimitIx(PM_AMM_CU_LIMIT)` first.
 */
export function swapIxs(args: {
  trader: PublicKey;
  marketId: U64;
  marketAuthority: PublicKey;
  direction: SwapDirection;
  amountIn: U64;
  minOutput?: U64;
}): TransactionInstruction[] {
  const { trader, marketAuthority } = args;
  const m = pmAmmMarketAccounts(args.marketId);
  const swap = pmAmmIx(
    "swap",
    { direction: { [args.direction]: {} }, amountIn: bn(args.amountIn), minOutput: bn(args.minOutput ?? 0) },
    {
      signer: trader,
      market: m.market,
      collateralMint: MINT,
      yesMint: m.yesMint,
      noMint: m.noMint,
      vault: m.vault,
      userCollateral: ataOf(trader),
      userYes: ataOf(trader, m.yesMint),
      userNo: ataOf(trader, m.noMint),
      daoUsdc: ataOf(PM_AMM_PROTOCOL_DAO),
      creatorUsdc: ataOf(marketAuthority),
      tokenProgram: TOKEN_PROGRAM_ID,
    },
  );
  return [
    ensureAtaIx(trader, trader, m.yesMint),
    ensureAtaIx(trader, trader, m.noMint),
    ensureAtaIx(trader, PM_AMM_PROTOCOL_DAO),
    ensureAtaIx(trader, marketAuthority),
    swap,
  ];
}

/**
 * `withdraw_liquidity`: `lp` burns `shares` of its position in market `marketId` and is paid the YES and NO tokens that
 * stand behind them. Its YES and NO accounts must exist. Only while the market is open: pm-AMM refuses it once the
 * market has resolved (error 6000), and then `claim_lp_residuals` is the way out.
 */
export function withdrawLiquidityIx(args: { lp: PublicKey; marketId: U64; shares: U64 }): TransactionInstruction {
  const m = pmAmmMarketAccounts(args.marketId);
  return pmAmmIx(
    "withdrawLiquidity",
    { sharesToBurn: bn(args.shares) },
    {
      signer: args.lp,
      market: m.market,
      collateralMint: MINT,
      yesMint: m.yesMint,
      noMint: m.noMint,
      lpPosition: lpPositionPda(m.market, args.lp),
      userYes: ataOf(args.lp, m.yesMint),
      userNo: ataOf(args.lp, m.noMint),
      tokenProgram: TOKEN_PROGRAM_ID,
    },
  );
}

/**
 * `claim_lp_residuals`: `lp` is paid the YES and NO tokens its position has accrued in market `marketId`. Allowed at any
 * time, also after the market settled (when `withdraw_liquidity` is refused with "already resolved"), so it is how a
 * settled market's seed comes back: this, then `claim_winnings` on the winning side. Its YES and NO accounts must exist.
 */
export function claimLpResidualsIx(args: { lp: PublicKey; marketId: U64 }): TransactionInstruction {
  const m = pmAmmMarketAccounts(args.marketId);
  return pmAmmIx(
    "claimLpResiduals",
    {},
    {
      signer: args.lp,
      market: m.market,
      yesMint: m.yesMint,
      noMint: m.noMint,
      lpPosition: lpPositionPda(m.market, args.lp),
      userYes: ataOf(args.lp, m.yesMint),
      userNo: ataOf(args.lp, m.noMint),
      tokenProgram: TOKEN_PROGRAM_ID,
    },
  );
}

/** `claim_winnings`: after market `marketId` resolved, `trader` swaps `amount` winning tokens for mUSDC. */
export function claimWinningsIx(args: { trader: PublicKey; marketId: U64; amount: U64 }): TransactionInstruction {
  const { trader } = args;
  const m = pmAmmMarketAccounts(args.marketId);
  return pmAmmIx(
    "claimWinnings",
    { amount: bn(args.amount) },
    {
      signer: trader,
      market: m.market,
      collateralMint: MINT,
      yesMint: m.yesMint,
      noMint: m.noMint,
      vault: m.vault,
      userYes: ataOf(trader, m.yesMint),
      userNo: ataOf(trader, m.noMint),
      userCollateral: ataOf(trader),
      tokenProgram: TOKEN_PROGRAM_ID,
    },
  );
}
