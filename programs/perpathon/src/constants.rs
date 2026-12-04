//! Protocol constants. Prices and chips are i64 "e6" fixed point.

use anchor_lang::prelude::{pubkey, Pubkey};

/// Slots in a league (`League.players` length).
pub const MAX_PLAYERS: usize = 48;
/// Perp markets: SOL, BTC, ETH.
pub const NUM_MARKETS: usize = 3;
/// Starting chips per player: 10,000 chips in e6.
pub const START_CHIPS_E6: i64 = 10_000_000_000;
/// Taker fee on traded notional, in basis points.
pub const TAKER_FEE_BPS: i64 = 5;
/// Smallest notional one trade may fill: 100 chips, in e6. Smaller trades
/// fail with `TradeTooSmall` (their fee would floor to nothing).
pub const MIN_TRADE_NOTIONAL_E6: i64 = 100_000_000;
/// Notional a player must trade within a stage to count as active at its
/// checkpoint (and escape the idle cut): 10,000 chips, 1x the starting stack.
pub const ACTIVE_STAGE_NOTIONAL_E6: u64 = 10_000_000_000;
/// Player slots `0..MAX_FEATURED` may get a spectator market.
pub const MAX_FEATURED: u8 = 8;
/// pm-AMM's minimum market duration: `initialize_market` requires `end_ts >
/// now + 300`, so `create_spectator_market` checks it first for a clear error.
pub const PM_AMM_MIN_DURATION_SECS: i64 = 300;
/// Metaplex Token Metadata, which pm-AMM calls to create the YES/NO token
/// metadata of a market.
pub const TOKEN_METADATA_PROGRAM_ID: Pubkey =
    pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
/// Minimum players for a league to start.
pub const MIN_PLAYERS: u8 = 2;
/// Basis-point denominator.
pub const BPS_DENOM: i64 = 10_000;
/// e6 fixed-point scale (1.0 = 1_000_000).
pub const PRICE_DECIMALS_E6: i64 = 1_000_000;

/// Limits on `create_league` parameters. Registration lasts at most 30 days
/// and a stage between a minute and 7 days.
pub const MAX_START_DELAY_SECS: i64 = 30 * 24 * 60 * 60;
pub const MIN_CHECKPOINT_INTERVAL_SECS: i64 = 60;
pub const MAX_CHECKPOINT_INTERVAL_SECS: i64 = 7 * 24 * 60 * 60;
pub const MAX_CHECKPOINTS: u8 = 10;
pub const MAX_CUT_BPS: u16 = 5_000;
pub const MAX_LEVERAGE: u16 = 50;
pub const MAX_CREATOR_FEE_BPS: u16 = 2_000;
/// `maint_bps * max_leverage` may not exceed this: the initial margin at max
/// leverage (1 / max_leverage of notional) must cover the maintenance margin.
pub const MAX_MAINT_TIMES_LEVERAGE: u32 = 10_000;

/// PDA seeds. League: `["league", creator, league_id_le]`. Market authority
/// (data-less pm-AMM signer, holds the spectator-market SOL budget):
/// `["mkt_auth", league]`.
pub const LEAGUE_SEED: &[u8] = b"league";
pub const MARKET_AUTH_SEED: &[u8] = b"mkt_auth";

/// Market indices into the 3-element position and mark arrays.
pub const MARKET_SOL: u8 = 0;
pub const MARKET_BTC: u8 = 1;
pub const MARKET_ETH: u8 = 2;

/// Pyth Pro (formerly Pyth Lazer) verifier program. Same address on mainnet,
/// devnet and testnet. Its `verify_message` checks an ed25519 signature,
/// verified by the ed25519 program earlier in the same transaction, against
/// the trusted signers in its storage account.
pub const PYTH_PRO_PROGRAM_ID: Pubkey = pubkey!("pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt");
/// The Pro program's storage: its PDA `["storage"]`, holding the trusted
/// signers and the treasury that collects the verification fee.
pub const PYTH_PRO_STORAGE: Pubkey = pubkey!("3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL");
/// The treasury named by the storage account on devnet (`verify_message`
/// checks it with `has_one = treasury`). Network-specific: mainnet's storage
/// names `Gx4MBPb1vqZLJajZmsKLg8fGw9ErhoKsR8LeKcCKFyak` instead.
pub const PYTH_PRO_TREASURY: Pubkey = pubkey!("opsLibxVY7Vz5eYMmSfX8cLFCFVYTtH6fr6MiifMpA7");

/// Pyth Pro price feed IDs, indexed by market: SOL/USD 6, BTC/USD 1,
/// ETH/USD 2.
pub const PRO_FEED_IDS: [u32; NUM_MARKETS] = [6, 1, 2];

/// Price-time rules per instruction (ruling R33), in microseconds against
/// the cluster clock and the league's newest price (`last_price_ts_us`).
///
/// A trade may use a price up to 10 s old and up to 10 s behind the league's
/// newest one: a player's wallet approval takes seconds.
pub const TRADE_MAX_AGE_US: i64 = 10_000_000;
pub const TRADE_GRACE_US: i64 = 10_000_000;
/// A liquidation or a checkpoint (a crank) uses a price at most 5 s old and
/// never behind the league's newest one, so it cannot be marked in
/// hindsight. A checkpoint's price must also be from its deadline on.
pub const CRANK_MAX_AGE_US: i64 = 5_000_000;
pub const CRANK_GRACE_US: i64 = 0;
/// Any price may be up to 5 s ahead of the cluster clock, which can trail
/// real time (Pro timestamps are real time).
pub const FUTURE_SKEW_US: i64 = 5_000_000;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pyth_pro_accounts_match_the_crate() {
        assert_eq!(PYTH_PRO_PROGRAM_ID, pyth_lazer_solana_contract::ID);
        assert_eq!(PYTH_PRO_STORAGE, pyth_lazer_solana_contract::STORAGE_ID);
        assert_eq!(
            Pubkey::find_program_address(
                &[pyth_lazer_solana_contract::STORAGE_SEED],
                &PYTH_PRO_PROGRAM_ID
            )
            .0,
            PYTH_PRO_STORAGE
        );
    }

    #[test]
    fn pro_feed_ids_are_distinct() {
        assert_ne!(PRO_FEED_IDS[0], PRO_FEED_IDS[1]);
        assert_ne!(PRO_FEED_IDS[0], PRO_FEED_IDS[2]);
        assert_ne!(PRO_FEED_IDS[1], PRO_FEED_IDS[2]);
    }
}
