//! Pure perps arithmetic: fills, equity, margin, liquidation, checkpoint cuts
//! and payouts. No account access; every function is unit tested.
//!
//! Units: prices, chips and PnL are i64 e6 fixed point; sizes are i64
//! base-asset e6. Products go through i128 and every narrowing is checked.

use anchor_lang::prelude::*;

use crate::constants::{BPS_DENOM, NUM_MARKETS, PRICE_DECIMALS_E6, TAKER_FEE_BPS};
use crate::errors::PerpathonError;

const E6: i128 = PRICE_DECIMALS_E6 as i128;
const BPS: i128 = BPS_DENOM as i128;
/// `PRICE_DECIMALS_E6` is `10^E6_EXPONENT`.
const E6_EXPONENT: i64 = 6;

/// A signed position in one market. Size is base-asset e6 (positive = long),
/// entry is the average entry price in e6, and flat is `{ 0, 0 }`.
#[zero_copy]
#[derive(Debug, PartialEq, Eq)]
pub struct Position {
    pub size: i64,
    pub entry: i64,
}

/// One alive player as seen by the checkpoint ranking.
#[derive(Clone, Copy, Debug)]
pub struct RankEntry {
    pub slot: u8,
    pub equity: i64,
    /// Traded at least `ACTIVE_STAGE_NOTIONAL_E6` of notional during the
    /// stage that just ended.
    pub active: bool,
    pub join_index: u8,
}

fn narrow(value: i128) -> Result<i64> {
    i64::try_from(value).map_err(|_| PerpathonError::MathOverflow.into())
}

/// `a * b / 1e6`, truncating toward zero.
fn mul_e6(a: i128, b: i128) -> Result<i128> {
    Ok(a.checked_mul(b).ok_or(PerpathonError::MathOverflow)? / E6)
}

/// Rescale a Pyth price (`price * 10^expo`) to e6, truncating toward zero.
pub fn normalize_price(price: i64, expo: i32) -> Result<i64> {
    let shift = E6_EXPONENT + i64::from(expo);
    // `None` means the power of ten does not fit an i128.
    let factor = u32::try_from(shift.unsigned_abs())
        .ok()
        .and_then(|exp| 10i128.checked_pow(exp));
    let scaled = if shift >= 0 {
        i128::from(price)
            .checked_mul(factor.ok_or(PerpathonError::MathOverflow)?)
            .ok_or(PerpathonError::MathOverflow)?
    } else {
        // A divisor beyond i128 exceeds any i64 price, so the result is 0.
        factor.map_or(0, |divisor| i128::from(price) / divisor)
    };
    narrow(scaled)
}

/// Apply a signed size `delta` at `price`. Returns the new position and the
/// PnL realised by the closed part. Adding re-averages the entry (truncated),
/// reducing keeps it, a flip re-enters at `price`, and flat resets it to 0.
pub fn apply_fill(pos: Position, delta: i64, price: i64) -> Result<(Position, i64)> {
    require!(delta != 0, PerpathonError::ZeroSize);
    let size = i128::from(pos.size);
    let delta_wide = i128::from(delta);
    let new_size = narrow(size + delta_wide)?;

    if size == 0 || (size > 0) == (delta_wide > 0) {
        // Opening or adding: weighted-average entry (a plain open sets it to `price`).
        let held = size.abs();
        let added = delta_wide.abs();
        let cost = held
            .checked_mul(i128::from(pos.entry))
            .and_then(|old| old.checked_add(added.checked_mul(i128::from(price))?))
            .ok_or(PerpathonError::MathOverflow)?;
        let entry = narrow(cost / (held + added))?;
        return Ok((
            Position {
                size: new_size,
                entry,
            },
            0,
        ));
    }

    // Reducing, closing or flipping.
    let closed = size.abs().min(delta_wide.abs());
    let realized = narrow(mul_e6(
        closed * size.signum(),
        i128::from(price) - i128::from(pos.entry),
    )?)?;
    let entry = if new_size == 0 {
        0
    } else if (new_size > 0) == (size > 0) {
        pos.entry
    } else {
        price
    };
    Ok((
        Position {
            size: new_size,
            entry,
        },
        realized,
    ))
}

/// Notional of one fill, `|delta| * price`, in e6 chips.
pub fn fill_notional(delta: i64, price: i64) -> Result<i64> {
    narrow(mul_e6(i128::from(delta).abs(), i128::from(price))?)
}

/// Total absolute notional (`sum |size| * mark`) in e6 chips.
pub fn notional(positions: &[Position; NUM_MARKETS], marks: &[i64; NUM_MARKETS]) -> Result<i64> {
    let mut total: i128 = 0;
    for (pos, mark) in positions.iter().zip(marks) {
        let value = mul_e6(i128::from(pos.size).abs(), i128::from(*mark))?;
        total = total
            .checked_add(value)
            .ok_or(PerpathonError::MathOverflow)?;
    }
    narrow(total)
}

/// `cash + sum size * (mark - entry)`: cash plus unrealised PnL, in e6 chips.
pub fn equity(
    cash: i64,
    positions: &[Position; NUM_MARKETS],
    marks: &[i64; NUM_MARKETS],
) -> Result<i64> {
    let mut total = i128::from(cash);
    for (pos, mark) in positions.iter().zip(marks) {
        let unrealized = mul_e6(
            i128::from(pos.size),
            i128::from(*mark) - i128::from(pos.entry),
        )?;
        total = total
            .checked_add(unrealized)
            .ok_or(PerpathonError::MathOverflow)?;
    }
    narrow(total)
}

/// Taker fee on a traded notional, `TAKER_FEE_BPS`, floored. Uses the
/// magnitude, so a signed notional never yields a negative fee.
pub fn taker_fee(notional_delta: i64) -> i64 {
    let fee = i128::from(notional_delta.unsigned_abs()) * i128::from(TAKER_FEE_BPS) / BPS;
    // At most i64::MAX * 5 / 10_000, so it fits.
    fee as i64
}

/// Liquidatable when equity is not positive or falls below the maintenance
/// margin: `equity * 10_000 < notional * maint_bps`.
pub fn is_liquidatable(equity: i64, notional: i64, maint_bps: u16) -> bool {
    equity <= 0 || i128::from(equity) * BPS < i128::from(notional) * i128::from(maint_bps)
}

/// A trade is allowed when post-trade equity is positive and either leverage
/// stays within `max_leverage` or the trade does not increase notional.
pub fn margin_ok(
    post_equity: i64,
    post_notional: i64,
    pre_notional: i64,
    max_leverage: u16,
) -> bool {
    post_equity > 0
        && (i128::from(post_notional) <= i128::from(post_equity) * i128::from(max_leverage)
            || post_notional <= pre_notional)
}

/// Slots to eliminate at a checkpoint.
///
/// Idle players (not active this stage) are all cut. Of the active players the
/// bottom `ceil(n * cut_bps / 10_000)` by equity are cut (at least one, never
/// all), ties going to the later joiner. If nobody is active, only the best
/// equity (earliest joiner on a tie) survives. A lone player is never cut.
pub fn select_cuts(alive: &[RankEntry], cut_bps: u16) -> Vec<u8> {
    if alive.len() <= 1 {
        return Vec::new();
    }
    let (mut active, idle): (Vec<RankEntry>, Vec<RankEntry>) =
        alive.iter().copied().partition(|entry| entry.active);

    if active.is_empty() {
        let keep = alive
            .iter()
            .max_by(|a, b| {
                a.equity
                    .cmp(&b.equity)
                    .then_with(|| b.join_index.cmp(&a.join_index))
            })
            .map(|entry| entry.slot);
        return alive
            .iter()
            .map(|entry| entry.slot)
            .filter(|slot| Some(*slot) != keep)
            .collect();
    }

    let mut cuts: Vec<u8> = idle.iter().map(|entry| entry.slot).collect();
    if active.len() >= 2 {
        let count = (active.len() * usize::from(cut_bps))
            .div_ceil(BPS_DENOM as usize)
            .max(1)
            .min(active.len() - 1);
        active.sort_by(|a, b| {
            a.equity
                .cmp(&b.equity)
                .then_with(|| b.join_index.cmp(&a.join_index))
        });
        cuts.extend(active.iter().take(count).map(|entry| entry.slot));
    }
    cuts
}

/// A survivor's share of the distributable pot: `distributable * final_equity
/// / total_final_equity`, floored. Zero when nobody has final equity.
pub fn payout(distributable: u64, final_equity: u64, total_final_equity: u64) -> u64 {
    if total_final_equity == 0 {
        return 0;
    }
    let share =
        u128::from(distributable) * u128::from(final_equity) / u128::from(total_final_equity);
    // A share above the pot only happens if `final_equity > total`; clamp so
    // payouts can never exceed what was distributable.
    share.min(u128::from(distributable)) as u64
}

/// The creator's cut of the pot, `pot * fee_bps / 10_000`, floored and never
/// above the pot.
pub fn creator_fee(pot: u64, fee_bps: u16) -> u64 {
    let fee = u128::from(pot) * u128::from(fee_bps) / BPS as u128;
    // `fee <= pot` for any `fee_bps <= 10_000`; the clamp keeps it true for
    // any input, so the distributable amount below cannot underflow.
    fee.min(u128::from(pot)) as u64
}

/// What the players share: the pot net of the creator fee.
pub fn distributable(pot: u64, fee_bps: u16) -> u64 {
    pot - creator_fee(pot, fee_bps)
}

/// One player's equal share of `distributable`, floored; the fallback payout
/// when nobody survived. Zero for an empty league instead of dividing by zero.
pub fn equal_share(distributable: u64, player_count: u8) -> u64 {
    distributable
        .checked_div(u64::from(player_count))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_expo_minus_8() {
        assert_eq!(normalize_price(15_012_345_678, -8).unwrap(), 150_123_456);
    }
    #[test]
    fn normalize_expo_minus_5() {
        assert_eq!(normalize_price(1_500_000, -5).unwrap(), 15_000_000);
    }
    #[test]
    fn fill_open_add_reduce_flip_close() {
        let p0 = Position { size: 0, entry: 0 };
        let (p1, r) = apply_fill(p0, 2_000_000, 100_000_000).unwrap();
        assert_eq!((p1.size, p1.entry, r), (2_000_000, 100_000_000, 0));
        let (p2, r) = apply_fill(p1, 2_000_000, 110_000_000).unwrap();
        assert_eq!((p2.size, p2.entry, r), (4_000_000, 105_000_000, 0));
        let (p3, r) = apply_fill(p2, -1_000_000, 120_000_000).unwrap();
        assert_eq!((p3.size, p3.entry, r), (3_000_000, 105_000_000, 15_000_000));
        let (p4, r) = apply_fill(p3, -5_000_000, 100_000_000).unwrap();
        assert_eq!(
            (p4.size, p4.entry, r),
            (-2_000_000, 100_000_000, -15_000_000)
        );
        let (p5, r) = apply_fill(p4, 2_000_000, 90_000_000).unwrap();
        assert_eq!((p5.size, p5.entry, r), (0, 0, 20_000_000));
    }
    #[test]
    fn equity_and_notional() {
        let pos = [
            Position {
                size: 2_000_000,
                entry: 100_000_000,
            },
            Position { size: 0, entry: 0 },
            Position { size: 0, entry: 0 },
        ];
        let marks = [110_000_000, 100_000_000_000, 4_000_000_000];
        assert_eq!(
            equity(10_000_000_000, &pos, &marks).unwrap(),
            10_020_000_000
        );
        assert_eq!(notional(&pos, &marks).unwrap(), 220_000_000);
    }
    #[test]
    fn liquidation_threshold() {
        assert!(is_liquidatable(400_000_000, 10_000_000_000, 500));
        assert!(!is_liquidatable(600_000_000, 10_000_000_000, 500));
        assert!(is_liquidatable(0, 0, 500));
    }
    #[test]
    fn margin_rules() {
        assert!(margin_ok(10_000_000_000, 200_000_000_000, 0, 20)); // exactly 20x ok
        assert!(!margin_ok(10_000_000_000, 200_000_000_001, 0, 20)); // over 20x rejected
        assert!(margin_ok(
            5_000_000_000,
            150_000_000_000,
            160_000_000_000,
            20
        )); // over but reducing ok
    }
    #[test]
    fn fill_notional_ignores_direction_and_checks_overflow() {
        assert_eq!(fill_notional(2_000_000, 110_000_000).unwrap(), 220_000_000);
        assert_eq!(fill_notional(-2_000_000, 110_000_000).unwrap(), 220_000_000);
        // |i64::MIN| does not fit an i64.
        assert_err(
            fill_notional(i64::MIN, 1_000_000),
            PerpathonError::MathOverflow,
        );
    }
    #[test]
    fn fee_is_5_bps() {
        assert_eq!(taker_fee(200_000_000_000), 100_000_000);
    }
    #[test]
    fn cuts_bottom_quarter_ties_to_later_joiner() {
        let e = |slot, equity, join| RankEntry {
            slot,
            equity,
            active: true,
            join_index: join,
        };
        let alive = [
            e(0, 100, 0),
            e(1, 50, 1),
            e(2, 50, 2),
            e(3, 200, 3),
            e(4, 10, 4),
            e(5, 300, 5),
            e(6, 90, 6),
            e(7, 80, 7),
        ];
        let mut c = select_cuts(&alive, 2500);
        c.sort();
        assert_eq!(c, vec![2, 4]); // ceil(8*0.25)=2: equity 10, then tie at 50 -> later joiner (slot 2)
    }
    #[test]
    fn idle_players_cut_then_quarter_of_rest() {
        let alive = [
            RankEntry {
                slot: 0,
                equity: 500,
                active: false,
                join_index: 0,
            },
            RankEntry {
                slot: 1,
                equity: 900,
                active: false,
                join_index: 1,
            },
            RankEntry {
                slot: 2,
                equity: 100,
                active: true,
                join_index: 2,
            },
            RankEntry {
                slot: 3,
                equity: 200,
                active: true,
                join_index: 3,
            },
            RankEntry {
                slot: 4,
                equity: 300,
                active: true,
                join_index: 4,
            },
        ];
        let mut c = select_cuts(&alive, 2500);
        c.sort();
        assert_eq!(c, vec![0, 1, 2]);
    }
    #[test]
    fn always_one_survivor() {
        let alive = [
            RankEntry {
                slot: 0,
                equity: 5,
                active: false,
                join_index: 0,
            },
            RankEntry {
                slot: 1,
                equity: 9,
                active: false,
                join_index: 1,
            },
        ];
        assert_eq!(select_cuts(&alive, 2500), vec![0]); // all idle: keep best equity
        assert!(select_cuts(&alive[..1], 2500).is_empty()); // lone player never cut
    }
    #[test]
    fn payouts_never_exceed_distributable() {
        let d = 28_500_000u64;
        let a = payout(d, 12_000_000_000, 21_000_000_000);
        let b = payout(d, 9_000_000_000, 21_000_000_000);
        assert_eq!((a, b), (16_285_714, 12_214_285));
        assert!(a + b <= d);
    }
    #[test]
    fn payout_zero_total_is_zero() {
        assert_eq!(payout(28_500_000, 0, 0), 0);
    }
    #[test]
    fn creator_fee_floors_and_distributable_is_the_rest() {
        assert_eq!(creator_fee(40_000_000, 500), 2_000_000);
        assert_eq!(distributable(40_000_000, 500), 38_000_000);
        // 5% of 19 units is 0.95: the creator gets 0, the players all 19.
        assert_eq!(creator_fee(19, 500), 0);
        assert_eq!(distributable(19, 500), 19);
        // The fee and the distributable amount always add up to the pot.
        for (pot, bps) in [(1, 2_000), (7, 333), (u64::MAX, 2_000), (123_456_789, 1)] {
            assert_eq!(creator_fee(pot, bps) + distributable(pot, bps), pot);
        }
        // A fee above 100% is clamped to the pot, never underflows.
        assert_eq!(creator_fee(1_000, u16::MAX), 1_000);
        assert_eq!(distributable(1_000, u16::MAX), 0);
    }
    #[test]
    fn equal_share_floors_and_tolerates_no_players() {
        assert_eq!(equal_share(38_000_000, 4), 9_500_000);
        assert_eq!(equal_share(10, 3), 3);
        assert_eq!(equal_share(10, 0), 0);
    }

    fn assert_err<T: std::fmt::Debug>(res: Result<T>, want: PerpathonError) {
        match res.unwrap_err() {
            Error::AnchorError(e) => assert_eq!(e.error_code_number, u32::from(want)),
            other => panic!("unexpected error: {other:?}"),
        }
    }
    #[test]
    fn fill_zero_size_rejected() {
        assert_err(
            apply_fill(
                Position {
                    size: 1_000_000,
                    entry: 100_000_000,
                },
                0,
                100_000_000,
            ),
            PerpathonError::ZeroSize,
        );
    }
    #[test]
    fn normalize_positive_expo_and_overflow() {
        assert_eq!(normalize_price(5, 2).unwrap(), 500_000_000);
        assert_eq!(normalize_price(-15_012_345_678, -8).unwrap(), -150_123_456); // truncates toward zero
        assert_eq!(normalize_price(123, -100).unwrap(), 0);
        assert_err(normalize_price(i64::MAX, 0), PerpathonError::MathOverflow);
        assert_err(normalize_price(1, 100), PerpathonError::MathOverflow);
    }
}
