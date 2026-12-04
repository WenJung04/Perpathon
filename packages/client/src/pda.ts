// Addresses of the devnet deployment and every PDA derived from them. `config/devnet.json` (read by the
// scripts) and these constants name the same accounts; a test keeps them equal.
import { BN } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import type { Market, U64 } from "./types.ts";

/** The Perpathon program. */
export const PROGRAM_ID = new PublicKey("2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq");
/** pm-AMM, the spectator markets' AMM. */
export const PM_AMM_PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
/** The mUSDC mint: the buy-in token and the pm-AMM collateral (6 decimals). */
export const MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");

/** The Pyth Pro accounts the program pins (see `constants.rs`), and the Pro feed IDs. The devnet treasury differs from mainnet's. */
export const PRO_ACCOUNTS = {
  program: new PublicKey("pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt"),
  storage: new PublicKey("3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL"),
  treasury: new PublicKey("opsLibxVY7Vz5eYMmSfX8cLFCFVYTtH6fr6MiifMpA7"),
  feeds: { SOL: 6, BTC: 1, ETH: 2 } as Record<Market, number>,
};

/** Metaplex Token Metadata: pm-AMM creates the YES/NO token metadata of a market through it. */
export const TOKEN_METADATA_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

/** pm-AMM's protocol DAO: gets half of the 2% swap fee, in mUSDC. */
export const PM_AMM_PROTOCOL_DAO = new PublicKey("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");

function u64le(value: U64): Buffer {
  return new BN(value.toString()).toArrayLike(Buffer, "le", 8);
}

/** `["league", creator, league_id_le]` */
export function leaguePda(creator: PublicKey, leagueId: U64): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("league"), creator.toBuffer(), u64le(leagueId)], PROGRAM_ID)[0];
}

/** `["mkt_auth", league]`: the data-less PDA that owns the spectator markets. */
export function marketAuthorityPda(league: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("mkt_auth"), league.toBuffer()], PROGRAM_ID)[0];
}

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
  const pm = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, PM_AMM_PROGRAM_ID)[0];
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

/** `["lp", market, lp]` */
export function lpPositionPda(market: PublicKey, lp: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("lp"), market.toBuffer(), lp.toBuffer()], PM_AMM_PROGRAM_ID)[0];
}

/** Associated token account of `owner` for `mint` (default mUSDC); `owner` may be a PDA. */
export function ataOf(owner: PublicKey, mint: PublicKey = MINT): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, true);
}
