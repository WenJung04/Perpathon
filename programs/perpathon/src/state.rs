//! On-chain accounts. `League` is one zero-copy account holding every player
//! slot, so a checkpoint can rank and cut all players in a single instruction.

use std::mem::size_of;

use anchor_lang::prelude::*;

use crate::constants::{MAX_PLAYERS, NUM_MARKETS};
use crate::math::Position;

/// League status: accepting players until `start_ts`.
pub const REGISTRATION: u8 = 0;
/// League status: started with enough players; trading and checkpoints run.
pub const LIVE: u8 = 1;
/// League status: every checkpoint done; survivors can claim.
pub const FINISHED: u8 = 2;
/// League status: started with too few players; buy-ins are refunded.
pub const CANCELLED: u8 = 3;

/// Slot status: no player yet.
pub const EMPTY: u8 = 0;
/// Slot status: trading.
pub const ALIVE: u8 = 1;
/// Slot status: closed out by `liquidate` or a checkpoint's margin sweep.
pub const LIQUIDATED: u8 = 2;
/// Slot status: cut at a checkpoint.
pub const CUT: u8 = 3;
/// Slot status: alive when the league finished; shares the pot.
pub const SURVIVOR: u8 = 4;

/// Largest account an instruction can allocate (`init`): 10 KiB.
const MAX_INIT_ACCOUNT_BYTES: usize = 10 * 1024;

/// One player's state. Fields are ordered widest first, with an explicit pad,
/// so the struct has no implicit padding (required by `Pod`).
#[zero_copy]
#[derive(Debug, PartialEq, Eq)]
pub struct PlayerSlot {
    pub owner: Pubkey,
    /// pm-AMM market on this player surviving (default pubkey = none).
    pub spectator_market: Pubkey,
    /// Free chips, e6.
    pub cash: i64,
    pub positions: [Position; NUM_MARKETS],
    /// Equity at the end of the league, e6 (set when SURVIVOR).
    pub final_equity: i64,
    pub status: u8,
    /// `checkpoints_done` when the player left the league (liquidated or cut).
    pub out_at_checkpoint: u8,
    /// 1 if the player traded during the current stage.
    pub traded_this_stage: u8,
    /// 1 once the payout or refund was taken.
    pub claimed: u8,
    /// Order of joining (0 = first); the checkpoint ranking tie-break.
    pub join_index: u8,
    pub _pad: [u8; 3],
}

impl PlayerSlot {
    /// Liquidation (by `liquidate` or a checkpoint's margin sweep): the
    /// player is out, the positions are closed and the chips are gone.
    pub fn liquidate(&mut self, checkpoints_done: u8) {
        self.status = LIQUIDATED;
        self.out_at_checkpoint = checkpoints_done;
        self.positions = [Position { size: 0, entry: 0 }; NUM_MARKETS];
        self.cash = 0;
    }
}

#[account(zero_copy)]
pub struct League {
    pub creator: Pubkey,
    pub mint: Pubkey,
    pub league_id: u64,
    /// Buy-in per player, in mint base units.
    pub buy_in: u64,
    pub start_ts: i64,
    /// Seconds between checkpoints; trading stage `n` ends at
    /// `start_ts + (n + 1) * checkpoint_interval`.
    pub checkpoint_interval: i64,
    /// Total buy-ins collected.
    pub pot: u64,
    /// Sum of survivors' `final_equity`, e6 (set at FINISHED).
    pub total_final_equity: u64,
    pub trade_count: u64,
    /// Cumulative traded notional, e6.
    pub volume_notional: u64,
    /// Share of alive players cut at each checkpoint, in basis points.
    pub cut_bps: u16,
    pub max_leverage: u16,
    /// Maintenance margin as basis points of notional.
    pub maint_bps: u16,
    /// Creator's share of the pot, in basis points.
    pub creator_fee_bps: u16,
    pub num_checkpoints: u8,
    pub checkpoints_done: u8,
    pub status: u8,
    pub player_count: u8,
    pub bump: u8,
    /// Bump of the `market_authority` PDA.
    pub auth_bump: u8,
    pub creator_fee_claimed: u8,
    pub _pad: [u8; 1],
    pub players: [PlayerSlot; MAX_PLAYERS],
}

impl League {
    /// Account size: Anchor discriminator plus the struct.
    pub const SPACE: usize = 8 + size_of::<League>();

    /// End of the current trading stage; the next checkpoint is due then.
    /// Saturates instead of overflowing on absurd parameters.
    pub fn next_checkpoint_ts(&self) -> i64 {
        let stages = i64::from(self.checkpoints_done).saturating_add(1);
        self.start_ts
            .saturating_add(stages.saturating_mul(self.checkpoint_interval))
    }

    /// End of the final stage. Saturates like `next_checkpoint_ts`.
    pub fn end_ts(&self) -> i64 {
        self.start_ts.saturating_add(
            i64::from(self.num_checkpoints).saturating_mul(self.checkpoint_interval),
        )
    }

    /// Slot index of `owner`. Slots fill in order and never empty, so only
    /// the first `player_count` slots can match.
    pub fn slot_of(&self, owner: &Pubkey) -> Option<usize> {
        self.players
            .iter()
            .take(usize::from(self.player_count))
            .position(|slot| slot.owner == *owner)
    }
}

// The account must fit a single `init`, and the layouts must stay padding-free
// (the `Pod` derive already enforces the latter).
const _: () = assert!(League::SPACE <= MAX_INIT_ACCOUNT_BYTES);
const _: () = assert!(size_of::<PlayerSlot>() == 136);

#[cfg(test)]
mod tests {
    use bytemuck::Zeroable;

    use super::*;

    fn league() -> League {
        let mut league = League::zeroed();
        league.start_ts = 1_000;
        league.checkpoint_interval = 600;
        league.num_checkpoints = 4;
        league
    }

    #[test]
    fn layout_sizes_are_pinned() {
        assert_eq!(size_of::<PlayerSlot>(), 136);
        assert_eq!(size_of::<League>(), 6672);
        assert_eq!(League::SPACE, 8 + 6672);
    }

    #[test]
    fn checkpoint_times() {
        let mut league = league();
        assert_eq!(league.next_checkpoint_ts(), 1_600);
        assert_eq!(league.end_ts(), 3_400);
        league.checkpoints_done = 3;
        assert_eq!(league.next_checkpoint_ts(), 3_400);
    }

    #[test]
    fn timestamps_saturate_instead_of_overflowing() {
        let mut league = league();
        league.checkpoint_interval = i64::MAX;
        assert_eq!(league.next_checkpoint_ts(), i64::MAX);
        assert_eq!(league.end_ts(), i64::MAX);
    }

    #[test]
    fn slot_of_only_matches_joined_slots() {
        let mut league = league();
        let alice = Pubkey::new_unique();
        let bob = Pubkey::new_unique();
        league.players[0].owner = alice;
        league.players[1].owner = bob;
        league.player_count = 2;
        assert_eq!(league.slot_of(&alice), Some(0));
        assert_eq!(league.slot_of(&bob), Some(1));
        assert_eq!(league.slot_of(&Pubkey::new_unique()), None);
        // An empty slot has the default owner; it must not count as joined.
        assert_eq!(league.slot_of(&Pubkey::default()), None);
    }
}
