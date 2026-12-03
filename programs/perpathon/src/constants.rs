//! Protocol constants. Prices and chips are i64 "e6" fixed point.

/// Slots in a league (`League.players` length).
pub const MAX_PLAYERS: usize = 48;
/// Perp markets: SOL, BTC, ETH.
pub const NUM_MARKETS: usize = 3;
/// Starting chips per player: 10,000 chips in e6.
pub const START_CHIPS_E6: i64 = 10_000_000_000;
/// Taker fee on traded notional, in basis points.
pub const TAKER_FEE_BPS: i64 = 5;
/// Oldest acceptable oracle publish time, in seconds.
pub const MAX_PRICE_AGE_SECS: i64 = 60;
/// Player slots `0..MAX_FEATURED` may get a spectator market.
pub const MAX_FEATURED: u8 = 8;
/// Minimum players for a league to start.
pub const MIN_PLAYERS: u8 = 2;
/// Basis-point denominator.
pub const BPS_DENOM: i64 = 10_000;
/// e6 fixed-point scale (1.0 = 1_000_000).
pub const PRICE_DECIMALS_E6: i64 = 1_000_000;

/// Market indices into the 3-element position and mark arrays.
pub const MARKET_SOL: u8 = 0;
pub const MARKET_BTC: u8 = 1;
pub const MARKET_ETH: u8 = 2;

/// Pyth price feed IDs (hex, no `0x` prefix), indexed by market.
pub const SOL_USD_FEED_ID: &str =
    "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
pub const BTC_USD_FEED_ID: &str =
    "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
pub const ETH_USD_FEED_ID: &str =
    "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";
