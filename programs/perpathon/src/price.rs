//! Oracle prices: Pyth Pro signed price messages, verified on chain, into e6
//! marks.
//!
//! `trade`, `liquidate` and `run_checkpoint` take a Pro message in its
//! `solana` format as their last argument, `price_message`: a 4-byte format
//! magic, the ed25519 signature, the signer's public key, the payload size
//! (u16 LE) and the payload. The transaction must carry an ed25519 program
//! instruction immediately before the program instruction, verifying that
//! signature over the payload bytes inside this instruction's data.
//!
//! `verify_and_read_marks` then:
//! 1. CPIs the Pro program's `verify_message` with the message. It pays the
//!    Pro fee from the signer, checks that the ed25519 instruction verified a
//!    signature located in this instruction's data over exactly these bytes
//!    (the same-bytes check Zellic's audit of Pyth Lazer asks consumers to
//!    rely on), that the signer is trusted and unexpired in the Pro storage,
//!    and returns the signed payload;
//! 2. parses that returned payload, and only it;
//! 3. checks its timestamp: at most `MAX_PRO_PRICE_AGE_US` old, at most
//!    `MAX_PRO_PRICE_LEAD_US` ahead of the clock, and not more than
//!    `PRICE_REORDER_GRACE_US` older than the newest price the league has
//!    used, which then moves forward to it;
//! 4. reads feeds 6, 1 and 2 (`PRO_FEED_IDS`) into e6 marks.

use anchor_lang::prelude::*;
use pyth_lazer_protocol::{
    payload::{PayloadData, PayloadFeedData, PayloadPropertyValue},
    time::TimestampUs,
    Price,
};
use pyth_lazer_solana_contract::cpi::{accounts::VerifyMessage, verify_message};
use solana_instructions_sysvar::load_current_index_checked;

use crate::{
    constants::{
        MAX_PRO_PRICE_AGE_US, MAX_PRO_PRICE_LEAD_US, NUM_MARKETS, PRICE_REORDER_GRACE_US,
        PRO_FEED_IDS, PYTH_PRO_PROGRAM_ID,
    },
    errors::PerpathonError,
    math::normalize_price,
};

const MICROS_PER_SEC: i64 = 1_000_000;

/// Verifies `price_message` through the Pyth Pro program and returns the
/// marks `[sol, btc, eth]` in e6 USD, moving `last_price_ts_us` (the league's)
/// forward to the message's timestamp.
///
/// `accounts` are the Pro program's `verify_message` accounts: the fee payer
/// (the instruction's signer, writable), the pinned storage and treasury, the
/// system program and the instructions sysvar. The ed25519 verify instruction
/// must be the one immediately before the executing instruction.
///
/// Fails with `InvalidPriceMessage` if no instruction precedes this one or the
/// payload does not parse, `StalePrice` if the timestamp is out of bounds,
/// `WrongPriceFeed` if a feed is missing and `InvalidPrice` if a price is not
/// positive. The Pro program's own refusals (no or wrong ed25519
/// instruction, other bytes, untrusted signer) fail the CPI.
pub fn verify_and_read_marks<'info>(
    accounts: VerifyMessage<'info>,
    price_message: Vec<u8>,
    clock: &Clock,
    last_price_ts_us: &mut i64,
) -> Result<[i64; NUM_MARKETS]> {
    let current = load_current_index_checked(&accounts.instructions_sysvar)?;
    let ed25519_instruction_index = current
        .checked_sub(1)
        .ok_or(PerpathonError::InvalidPriceMessage)?;
    let verified = verify_message(
        CpiContext::new(PYTH_PRO_PROGRAM_ID, accounts),
        price_message,
        ed25519_instruction_index,
        0,
    )?
    .get();
    let payload = PayloadData::deserialize_slice_le(&verified.payload)
        .map_err(|_| PerpathonError::InvalidPriceMessage)?;
    accept_timestamp(payload.timestamp_us, clock, last_price_ts_us)?;
    marks_of(&payload)
}

/// Freshness and the league's forward-only rule for a message timestamped
/// `timestamp`; on success `last_price_ts_us` becomes the later of the two.
pub fn accept_timestamp(
    timestamp: TimestampUs,
    clock: &Clock,
    last_price_ts_us: &mut i64,
) -> Result<()> {
    let timestamp_us =
        i64::try_from(timestamp.as_micros()).map_err(|_| PerpathonError::InvalidPriceMessage)?;
    let now_us = i128::from(clock.unix_timestamp) * i128::from(MICROS_PER_SEC);
    let age_us = now_us - i128::from(timestamp_us);
    require!(
        age_us <= i128::from(MAX_PRO_PRICE_AGE_US) && -age_us <= i128::from(MAX_PRO_PRICE_LEAD_US),
        PerpathonError::StalePrice
    );
    require!(
        timestamp_us.saturating_add(PRICE_REORDER_GRACE_US) >= *last_price_ts_us,
        PerpathonError::StalePrice
    );
    *last_price_ts_us = (*last_price_ts_us).max(timestamp_us);
    Ok(())
}

/// Marks `[sol, btc, eth]` in e6 USD from a payload's feeds, found by feed ID
/// in any order; other feeds are ignored. A market's feed missing, listed
/// twice, or without a price or exponent is `WrongPriceFeed`; a price that is
/// absent (Pro encodes it as 0), negative or rounds to 0 in e6 is
/// `InvalidPrice`.
pub fn marks_of(payload: &PayloadData) -> Result<[i64; NUM_MARKETS]> {
    let mut marks = [None; NUM_MARKETS];
    for feed in &payload.feeds {
        let Some(market) = PRO_FEED_IDS.iter().position(|id| *id == feed.feed_id.0) else {
            continue;
        };
        require!(marks[market].is_none(), PerpathonError::WrongPriceFeed);
        marks[market] = Some(mark_of(feed)?);
    }
    let mut out = [0; NUM_MARKETS];
    for (out, mark) in out.iter_mut().zip(marks) {
        *out = mark.ok_or(PerpathonError::WrongPriceFeed)?;
    }
    Ok(out)
}

fn mark_of(feed: &PayloadFeedData) -> Result<i64> {
    let mut price = None;
    let mut exponent = None;
    for property in &feed.properties {
        match property {
            PayloadPropertyValue::Price(value) => price = Some(*value),
            PayloadPropertyValue::Exponent(value) => exponent = Some(*value),
            _ => {}
        }
    }
    let (Some(price), Some(exponent)) = (price, exponent) else {
        return err!(PerpathonError::WrongPriceFeed);
    };
    let raw = price.map_or(0, Price::mantissa_i64);
    require!(raw > 0, PerpathonError::InvalidPrice);
    let mark = normalize_price(raw, i32::from(exponent))?;
    require!(mark > 0, PerpathonError::InvalidPrice);
    Ok(mark)
}

#[cfg(test)]
mod tests {
    use pyth_lazer_protocol::{ChannelId, PriceFeedId};

    use super::*;

    /// `solana.data` of `tests/fixtures/pyth_pro_message.json`: a real Pro
    /// message for feeds 6, 1 and 2 (price and exponent), fetched from
    /// `/v1/latest_price` on 4 Dec 2026.
    const REAL_MESSAGE_HEX: &str = "b9011a82d66144520a8d2212bbf50660743e3340b2525d02ed93de4871bad67cb6aa8a3e607031d32a714547d9e60d5ea9cac458a597c26c3b2cc66588923bc16918870080efc1f480c5615af3fb673d42287e993da9fbc3506b6e41dfa32950820c2e6c410075d3c79380ef13b5c86106000303060000000200a2526b8f0100000004f8ff0100000002003b36b700b504000004f8ff020000000200f09d82342400000004f8ff";
    /// The fixture's `parsed.timestampUs`.
    const REAL_TIMESTAMP_US: i64 = 1_796_364_519_600_000;
    /// Bytes before the payload: magic, signature, public key, payload size.
    const HEADER_LEN: usize = 4 + 64 + 32 + 2;

    fn feed(id: u32, properties: Vec<PayloadPropertyValue>) -> PayloadFeedData {
        PayloadFeedData {
            feed_id: PriceFeedId(id),
            properties,
        }
    }

    fn priced(id: u32, mantissa: i64, exponent: i16) -> PayloadFeedData {
        feed(
            id,
            vec![
                PayloadPropertyValue::Price(Price::from_mantissa(mantissa).ok()),
                PayloadPropertyValue::Exponent(exponent),
            ],
        )
    }

    fn payload(feeds: Vec<PayloadFeedData>) -> PayloadData {
        PayloadData {
            timestamp_us: TimestampUs::from_micros(1_000_000_000),
            channel_id: ChannelId(3),
            feeds,
        }
    }

    /// SOL at 100, BTC at 100_000 and ETH at 4_000, exponent -8.
    fn default_feeds() -> Vec<PayloadFeedData> {
        vec![
            priced(6, 10_000_000_000, -8),
            priced(1, 10_000_000_000_000, -8),
            priced(2, 400_000_000_000, -8),
        ]
    }

    fn clock_at(unix_timestamp: i64) -> Clock {
        Clock {
            unix_timestamp,
            ..Clock::default()
        }
    }

    fn assert_err<T: std::fmt::Debug>(res: Result<T>, want: PerpathonError) {
        match res.unwrap_err() {
            Error::AnchorError(e) => assert_eq!(e.error_code_number, u32::from(want)),
            other => panic!("unexpected error: {other:?}"),
        }
    }

    fn decode_hex(hex: &str) -> Vec<u8> {
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn the_real_fixture_payload_reads_as_pyth_parsed_it() {
        let message = decode_hex(REAL_MESSAGE_HEX);
        let size = usize::from(u16::from_le_bytes([message[100], message[101]]));
        assert_eq!(message.len(), HEADER_LEN + size);
        let payload = PayloadData::deserialize_slice_le(&message[HEADER_LEN..]).unwrap();
        assert_eq!(
            i64::try_from(payload.timestamp_us.as_micros()).unwrap(),
            REAL_TIMESTAMP_US
        );
        // Pyth's parsed view: SOL 6701142690, BTC 5175447598651 and ETH
        // 155499798000, all at exponent -8; e6 truncates the last 2 digits.
        assert_eq!(
            marks_of(&payload).unwrap(),
            [67_011_426, 51_754_475_986, 1_554_997_980]
        );
    }

    #[test]
    fn marks_are_normalised_to_e6_for_any_exponent() {
        let payload = payload(vec![
            priced(6, 15_012_345_678, -8),
            priced(1, 6_500_012, -2),
            priced(2, 4_000, 0),
        ]);
        assert_eq!(
            marks_of(&payload).unwrap(),
            [150_123_456, 65_000_120_000, 4_000_000_000]
        );
    }

    #[test]
    fn feeds_are_found_by_id_in_any_order_and_others_are_ignored() {
        let mut feeds = default_feeds();
        feeds.reverse();
        feeds.insert(1, priced(3, 999, -8));
        assert_eq!(
            marks_of(&payload(feeds)).unwrap(),
            [100_000_000, 100_000_000_000, 4_000_000_000]
        );
    }

    #[test]
    fn a_missing_or_doubled_feed_is_wrong() {
        for missing in 0..NUM_MARKETS {
            let mut feeds = default_feeds();
            feeds.remove(missing);
            assert_err(marks_of(&payload(feeds)), PerpathonError::WrongPriceFeed);
        }
        // An unrelated feed in a market's place.
        let mut feeds = default_feeds();
        feeds[2] = priced(7, 400_000_000_000, -8);
        assert_err(marks_of(&payload(feeds)), PerpathonError::WrongPriceFeed);
        // The same feed twice, whatever the prices.
        let mut feeds = default_feeds();
        feeds.push(priced(6, 10_000_000_000, -8));
        assert_err(marks_of(&payload(feeds)), PerpathonError::WrongPriceFeed);
    }

    #[test]
    fn a_feed_without_price_or_exponent_is_wrong() {
        let mut feeds = default_feeds();
        feeds[0] = feed(6, vec![PayloadPropertyValue::Exponent(-8)]);
        assert_err(marks_of(&payload(feeds)), PerpathonError::WrongPriceFeed);
        let mut feeds = default_feeds();
        feeds[1] = feed(
            1,
            vec![PayloadPropertyValue::Price(
                Price::from_mantissa(10_000_000_000_000).ok(),
            )],
        );
        assert_err(marks_of(&payload(feeds)), PerpathonError::WrongPriceFeed);
    }

    #[test]
    fn a_price_that_is_absent_negative_or_rounds_to_zero_is_invalid() {
        // Absent (no publisher data: encoded as 0), negative, and 0.0000005
        // USD, which is 0 in e6.
        for (index, sol) in [
            feed(
                6,
                vec![
                    PayloadPropertyValue::Price(None),
                    PayloadPropertyValue::Exponent(-8),
                ],
            ),
            priced(6, -1, -8),
            priced(6, 50, -8),
        ]
        .into_iter()
        .enumerate()
        {
            let mut feeds = default_feeds();
            feeds[0] = sol;
            let result = marks_of(&payload(feeds));
            assert!(result.is_err(), "case {index}");
            assert_err(result, PerpathonError::InvalidPrice);
        }
        // Every market is checked, not just the first.
        let mut feeds = default_feeds();
        feeds[2] = priced(2, -5_000_000, -8);
        assert_err(marks_of(&payload(feeds)), PerpathonError::InvalidPrice);
    }

    /// A message timestamped `offset_us` from a clock at 1_000 s, against a
    /// league whose newest price is `last`. Returns the result and the
    /// league's newest price afterwards.
    fn accept(offset_us: i64, last: i64) -> (Result<()>, i64) {
        let mut last_price_ts_us = last;
        let timestamp = TimestampUs::from_micros((1_000_000_000 + offset_us).unsigned_abs());
        let result = accept_timestamp(timestamp, &clock_at(1_000), &mut last_price_ts_us);
        (result, last_price_ts_us)
    }

    #[test]
    fn a_price_may_be_10_s_old_and_5_s_ahead() {
        assert_eq!(accept(-10_000_000, 0), (Ok(()), 990_000_000));
        assert_eq!(accept(5_000_000, 0), (Ok(()), 1_005_000_000));
        let (result, last) = accept(-10_000_001, 0);
        assert_err(result, PerpathonError::StalePrice);
        assert_eq!(last, 0);
        let (result, last) = accept(5_000_001, 0);
        assert_err(result, PerpathonError::StalePrice);
        assert_eq!(last, 0);
    }

    #[test]
    fn a_league_only_moves_forward_with_a_2_s_grace() {
        let newest = 1_000_000_000;
        // Up to 2 s older than the newest price used: accepted, and the newest
        // price stays.
        assert_eq!(accept(-2_000_000, newest), (Ok(()), newest));
        // Older still: refused, nothing moves.
        let (result, last) = accept(-2_000_001, newest);
        assert_err(result, PerpathonError::StalePrice);
        assert_eq!(last, newest);
        // Newer: accepted, and it becomes the newest.
        assert_eq!(accept(1, newest), (Ok(()), newest + 1));
    }

    #[test]
    fn a_timestamp_beyond_i64_is_malformed() {
        let mut last = 0;
        assert_err(
            accept_timestamp(TimestampUs::MAX, &clock_at(1_000), &mut last),
            PerpathonError::InvalidPriceMessage,
        );
        assert_eq!(last, 0);
    }
}
