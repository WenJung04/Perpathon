//! Events (`emit!`, logged as `Program data: <base64>`), so keepers and
//! frontends can follow a league from transaction logs. They stay small: the
//! rest is in the league account.

use anchor_lang::prelude::*;

use crate::constants::NUM_MARKETS;

/// A fill by `trade`.
#[event]
#[derive(Debug, PartialEq, Eq)]
pub struct TradeEvent {
    pub league: Pubkey,
    pub player: Pubkey,
    pub market: u8,
    /// Signed size filled, base asset e6.
    pub size_delta: i64,
    /// Fill price (the market's mark), e6.
    pub price: i64,
    /// Taker fee paid, e6 chips.
    pub fee: i64,
}

/// A player eliminated by `liquidate`. A checkpoint's own margin sweep is
/// reported in `CheckpointEvent::liquidated` instead.
#[event]
#[derive(Debug, PartialEq, Eq)]
pub struct LiquidationEvent {
    pub league: Pubkey,
    pub player: Pubkey,
    pub slot: u8,
    /// Equity at the marks, e6: below the maintenance margin.
    pub equity: i64,
}

/// A checkpoint by `run_checkpoint`.
#[event]
#[derive(Debug, PartialEq, Eq)]
pub struct CheckpointEvent {
    pub league: Pubkey,
    /// 0-based index of the checkpoint: the `out_at_checkpoint` of the
    /// players it removed.
    pub index: u8,
    /// The marks it used, e6, indexed by market.
    pub marks: [i64; NUM_MARKETS],
    /// Slots cut.
    pub cut: Vec<u8>,
    /// Slots liquidated by its margin sweep.
    pub liquidated: Vec<u8>,
    /// It was the last checkpoint: the league is FINISHED.
    pub finished: bool,
}

/// A payout or refund taken by `claim`.
#[event]
#[derive(Debug, PartialEq, Eq)]
pub struct ClaimEvent {
    pub league: Pubkey,
    pub player: Pubkey,
    /// In base units of the league's mint.
    pub amount: u64,
}
