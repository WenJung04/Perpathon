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
/// Oldest acceptable oracle publish time, in seconds.
pub const MAX_PRICE_AGE_SECS: i64 = 60;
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

/// Pyth price feed IDs, indexed by market. SOL/USD is
/// `0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d`.
pub const SOL_USD_FEED_ID: [u8; 32] = [
    0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1, 0xda, 0x39,
    0x2a, 0x0d, 0x2f, 0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8, 0xc2, 0x80, 0xb5, 0x6d,
];
/// BTC/USD: `0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43`.
pub const BTC_USD_FEED_ID: [u8; 32] = [
    0xe6, 0x2d, 0xf6, 0xc8, 0xb4, 0xa8, 0x5f, 0xe1, 0xa6, 0x7d, 0xb4, 0x4d, 0xc1, 0x2d, 0xe5, 0xdb,
    0x33, 0x0f, 0x7a, 0xc6, 0x6b, 0x72, 0xdc, 0x65, 0x8a, 0xfe, 0xdf, 0x0f, 0x4a, 0x41, 0x5b, 0x43,
];
/// ETH/USD: `0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace`.
pub const ETH_USD_FEED_ID: [u8; 32] = [
    0xff, 0x61, 0x49, 0x1a, 0x93, 0x11, 0x12, 0xdd, 0xf1, 0xbd, 0x81, 0x47, 0xcd, 0x1b, 0x64, 0x13,
    0x75, 0xf7, 0x9f, 0x58, 0x25, 0x12, 0x6d, 0x66, 0x54, 0x80, 0x87, 0x46, 0x34, 0xfd, 0x0a, 0xce,
];

/// The Pyth push oracle. It keeps one `PriceUpdateV2` account per feed and
/// shard, at its PDA `[shard_id_le, feed_id]`, owned by the Pyth Receiver.
/// Updates only move forward in time and anyone can push one.
pub const PYTH_PUSH_ORACLE_ID: Pubkey = pubkey!("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
/// The push-oracle shard whose feed accounts the program reads.
pub const PRICE_FEED_SHARD_ID: u16 = 0;

/// The only price accounts `trade`, `liquidate` and `run_checkpoint` accept:
/// the shard-0 push-oracle feed accounts of SOL/USD, BTC/USD and ETH/USD
/// (PDAs of `PYTH_PUSH_ORACLE_ID`, recomputed in the tests below). Pinning
/// them means nobody can choose which update in the age window marks them.
pub const SOL_PRICE_FEED: Pubkey = pubkey!("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
pub const BTC_PRICE_FEED: Pubkey = pubkey!("4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo");
pub const ETH_PRICE_FEED: Pubkey = pubkey!("42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC");

#[cfg(test)]
mod tests {
    use pyth_solana_receiver_sdk::price_update::get_feed_id_from_hex;

    use super::*;

    /// The push oracle's PDA of `feed_id` on `PRICE_FEED_SHARD_ID`.
    fn push_feed_address(feed_id: &[u8; 32]) -> Pubkey {
        Pubkey::find_program_address(
            &[&PRICE_FEED_SHARD_ID.to_le_bytes(), feed_id],
            &PYTH_PUSH_ORACLE_ID,
        )
        .0
    }

    #[test]
    fn price_feed_accounts_are_the_push_oracle_pdas() {
        assert_eq!(
            PYTH_PUSH_ORACLE_ID,
            pyth_solana_receiver_sdk::PYTH_PUSH_ORACLE_ID
        );
        assert_eq!(push_feed_address(&SOL_USD_FEED_ID), SOL_PRICE_FEED);
        assert_eq!(push_feed_address(&BTC_USD_FEED_ID), BTC_PRICE_FEED);
        assert_eq!(push_feed_address(&ETH_USD_FEED_ID), ETH_PRICE_FEED);
    }

    #[test]
    fn feed_ids_match_the_published_hex() {
        let published = [
            (
                SOL_USD_FEED_ID,
                "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
            ),
            (
                BTC_USD_FEED_ID,
                "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
            ),
            (
                ETH_USD_FEED_ID,
                "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace",
            ),
        ];
        for (feed_id, hex) in published {
            assert_eq!(feed_id, get_feed_id_from_hex(hex).unwrap(), "{hex}");
        }
    }
}
