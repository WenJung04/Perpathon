//! Oracle prices: reads the three Pyth `PriceUpdateV2` accounts into e6 marks.
//!
//! An update is only trusted when it was posted by the Pyth Receiver program
//! (the owner check `Account<PriceUpdateV2>` performs), is fully verified,
//! carries the expected feed ID and is at most `MAX_PRICE_AGE_SECS` old.

use anchor_lang::prelude::*;
use pyth_solana_receiver_sdk::{
    error::GetPriceError,
    price_update::{get_feed_id_from_hex, PriceUpdateV2},
};

use crate::{
    constants::{
        BTC_USD_FEED_ID, ETH_USD_FEED_ID, MAX_PRICE_AGE_SECS, NUM_MARKETS, SOL_USD_FEED_ID,
    },
    errors::PerpathonError,
    math::normalize_price,
};

/// Marks `[sol, btc, eth]` in e6 USD. Fails with `WrongPriceFeed` if an
/// account carries another feed, `StalePrice` if it is too old (or not fully
/// verified) and `InvalidPrice` if it is not positive.
pub fn read_marks(
    sol: &PriceUpdateV2,
    btc: &PriceUpdateV2,
    eth: &PriceUpdateV2,
    clock: &Clock,
) -> Result<[i64; NUM_MARKETS]> {
    Ok([
        read_mark(sol, SOL_USD_FEED_ID, clock)?,
        read_mark(btc, BTC_USD_FEED_ID, clock)?,
        read_mark(eth, ETH_USD_FEED_ID, clock)?,
    ])
}

fn read_mark(update: &PriceUpdateV2, feed_id_hex: &str, clock: &Clock) -> Result<i64> {
    let feed_id = get_feed_id_from_hex(feed_id_hex).map_err(price_error)?;
    let price = update
        .get_price_no_older_than(clock, MAX_PRICE_AGE_SECS.unsigned_abs(), &feed_id)
        .map_err(price_error)?;
    let mark = normalize_price(price.price, price.exponent)?;
    require!(mark > 0, PerpathonError::InvalidPrice);
    Ok(mark)
}

/// Keeps a feed mismatch apart from an unusable price. Everything else the
/// SDK can report (too old, not fully verified) means the price cannot be
/// used now, which is what `StalePrice` says.
fn price_error(err: GetPriceError) -> Error {
    match err {
        GetPriceError::MismatchedFeedId => PerpathonError::WrongPriceFeed,
        _ => PerpathonError::StalePrice,
    }
    .into()
}

#[cfg(test)]
mod tests {
    use pyth_solana_receiver_sdk::price_update::{PriceFeedMessage, VerificationLevel};

    use super::*;

    fn update(feed_id_hex: &str, price: i64, exponent: i32) -> PriceUpdateV2 {
        PriceUpdateV2 {
            write_authority: Pubkey::default(),
            verification_level: VerificationLevel::Full,
            price_message: PriceFeedMessage {
                feed_id: get_feed_id_from_hex(feed_id_hex).unwrap(),
                price,
                conf: 0,
                exponent,
                publish_time: 1_000,
                prev_publish_time: 999,
                ema_price: price,
                ema_conf: 0,
            },
            posted_slot: 0,
        }
    }

    fn clock() -> Clock {
        Clock {
            unix_timestamp: 1_000,
            ..Clock::default()
        }
    }

    fn assert_err<T: std::fmt::Debug>(res: Result<T>, want: PerpathonError) {
        match res.unwrap_err() {
            Error::AnchorError(e) => assert_eq!(e.error_code_number, u32::from(want)),
            other => panic!("unexpected error: {other:?}"),
        }
    }

    #[test]
    fn marks_are_normalised_to_e6_for_any_exponent() {
        let sol = update(SOL_USD_FEED_ID, 15_012_345_678, -8);
        let btc = update(BTC_USD_FEED_ID, 6_500_012, -2);
        let eth = update(ETH_USD_FEED_ID, 4_000, 0);
        assert_eq!(
            read_marks(&sol, &btc, &eth, &clock()).unwrap(),
            [150_123_456, 65_000_120_000, 4_000_000_000]
        );
    }

    #[test]
    fn feed_constants_are_valid_and_distinct() {
        let ids = [SOL_USD_FEED_ID, BTC_USD_FEED_ID, ETH_USD_FEED_ID]
            .map(|hex| get_feed_id_from_hex(hex).unwrap());
        assert_ne!(ids[0], ids[1]);
        assert_ne!(ids[0], ids[2]);
        assert_ne!(ids[1], ids[2]);
    }

    #[test]
    fn a_swapped_feed_is_wrong_not_stale() {
        let sol = update(SOL_USD_FEED_ID, 100_000_000, -6);
        let btc = update(BTC_USD_FEED_ID, 100_000_000_000, -6);
        let eth = update(ETH_USD_FEED_ID, 4_000_000_000, -6);
        assert_err(
            read_marks(&btc, &sol, &eth, &clock()),
            PerpathonError::WrongPriceFeed,
        );
    }

    #[test]
    fn a_price_that_rounds_to_zero_is_invalid() {
        let sol = update(SOL_USD_FEED_ID, 50, -8);
        let btc = update(BTC_USD_FEED_ID, 100_000_000_000, -6);
        let eth = update(ETH_USD_FEED_ID, 4_000_000_000, -6);
        assert_err(
            read_marks(&sol, &btc, &eth, &clock()),
            PerpathonError::InvalidPrice,
        );
    }
}
