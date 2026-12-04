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
    /// Equity when the player left the league, e6: at the checkpoint marks
    /// when CUT (for display) or at the final marks when SURVIVOR (their share
    /// of the pot). 0 when LIQUIDATED or still ALIVE.
    pub final_equity: i64,
    /// Notional traded in the current stage, e6. The player is active at the
    /// checkpoint once it reaches `ACTIVE_STAGE_NOTIONAL_E6`.
    pub stage_notional: u64,
    pub status: u8,
    /// `checkpoints_done` when the player left the league (liquidated or cut).
    pub out_at_checkpoint: u8,
    /// 1 once the payout or refund was taken.
    pub claimed: u8,
    /// Order of joining (0 = first); the checkpoint ranking tie-break.
    pub join_index: u8,
    pub _pad: [u8; 4],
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

    /// Cut at a checkpoint: the player is out with `equity` (their equity at
    /// the checkpoint marks) as chips and final equity, positions closed.
    /// Only survivors are paid, so this is for display.
    pub fn cut(&mut self, checkpoints_done: u8, equity: i64) {
        self.close_out(equity);
        self.status = CUT;
        self.out_at_checkpoint = checkpoints_done;
    }

    /// Alive when the league finishes: positions closed at the final marks,
    /// `equity` is the final equity the pot is shared by.
    pub fn survive(&mut self, equity: i64) {
        self.close_out(equity);
        self.status = SURVIVOR;
    }

    fn close_out(&mut self, equity: i64) {
        self.final_equity = equity;
        self.cash = equity;
        self.positions = [Position { size: 0, entry: 0 }; NUM_MARKETS];
    }
}

#[account(zero_copy)]
pub struct League {
    pub creator: Pubkey,
    pub mint: Pubkey,
    pub league_id: u64,
    /// Buy-in per player, in mint base units.
    pub buy_in: u64,
    /// Registration closes and the league can start at this time.
    pub start_ts: i64,
    /// Length of every trading stage, in seconds.
    pub checkpoint_interval: i64,
    /// When the current trading stage began: the time `start_league` made the
    /// league LIVE, then the time of each checkpoint. The next checkpoint is
    /// due `checkpoint_interval` later, so a late start or a late crank delays
    /// the stages that follow instead of shortening them. 0 until LIVE.
    pub stage_start_ts: i64,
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
    /// Timestamp of the newest Pyth Pro price the league has used, in
    /// microseconds. A trade's price may trail it by `TRADE_GRACE_US`; a
    /// liquidation's or checkpoint's may not trail it at all. Carved out of
    /// `_reserved`, so leagues created before it read 0.
    pub last_price_ts_us: i64,
    /// Zeroed space for fields added later, so leagues already on chain keep
    /// a valid layout.
    pub _reserved: [u8; 248],
    pub players: [PlayerSlot; MAX_PLAYERS],
}

impl League {
    /// Account size: Anchor discriminator plus the struct.
    pub const SPACE: usize = 8 + size_of::<League>();

    /// End of the current trading stage, one interval after it began; the
    /// next checkpoint is due then. Saturates instead of overflowing on
    /// absurd parameters.
    pub fn next_checkpoint_ts(&self) -> i64 {
        self.stage_start_ts.saturating_add(self.checkpoint_interval)
    }

    /// When the league is expected to end. Saturates like `next_checkpoint_ts`.
    ///
    /// - REGISTRATION: nominal, `start_ts + num_checkpoints * interval`.
    /// - Otherwise: projected from the current stage, `stage_start_ts +
    ///   (num_checkpoints - checkpoints_done) * interval`. It moves later when
    ///   a checkpoint runs late, never earlier, and is at least the nominal
    ///   end. It is only meaningful for a LIVE league: a CANCELLED league
    ///   never started (`stage_start_ts` is 0) and a FINISHED one reports the
    ///   start of its last stage.
    pub fn end_ts(&self) -> i64 {
        if self.status == REGISTRATION {
            return self.start_ts.saturating_add(
                i64::from(self.num_checkpoints).saturating_mul(self.checkpoint_interval),
            );
        }
        let stages_left = self.num_checkpoints.saturating_sub(self.checkpoints_done);
        self.stage_start_ts
            .saturating_add(i64::from(stages_left).saturating_mul(self.checkpoint_interval))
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
const _: () = assert!(size_of::<PlayerSlot>() == 144);

#[cfg(test)]
mod tests {
    use std::mem::offset_of;

    use bytemuck::Zeroable;

    use super::*;

    fn league() -> League {
        let mut league = League::zeroed();
        league.start_ts = 1_000;
        league.checkpoint_interval = 600;
        league.num_checkpoints = 4;
        league
    }

    /// `league()` after `start_league` ran on time.
    fn live_league() -> League {
        let mut league = league();
        league.status = LIVE;
        league.stage_start_ts = league.start_ts;
        league
    }

    #[test]
    fn layout_sizes_are_pinned() {
        assert_eq!(size_of::<PlayerSlot>(), 144);
        // 160 bytes of fields, 248 reserved, 48 slots.
        assert_eq!(size_of::<League>(), 160 + 248 + 48 * 144);
        assert_eq!(size_of::<League>(), 7320);
        assert_eq!(League::SPACE, 8 + 7320);
    }

    /// `last_price_ts_us` took the first 8 bytes of what was `_reserved`
    /// (256 bytes at offset 152), which every league zeroed: a league created
    /// before it reads 0, and the slots did not move.
    #[test]
    fn last_price_ts_us_was_carved_from_the_reserved_space() {
        assert_eq!(offset_of!(League, last_price_ts_us), 152);
        assert_eq!(offset_of!(League, _reserved), 160);
        assert_eq!(offset_of!(League, players), 152 + 256);
    }

    #[test]
    fn checkpoint_times_follow_the_stage_start() {
        let mut league = live_league();
        assert_eq!(league.next_checkpoint_ts(), 1_600);
        assert_eq!(league.end_ts(), 3_400);

        // On-time cranks keep the nominal schedule.
        league.checkpoints_done = 3;
        league.stage_start_ts = 2_800;
        assert_eq!(league.next_checkpoint_ts(), 3_400);
        assert_eq!(league.end_ts(), 3_400);

        // A late crank (checkpoint 3 ran at 3_100 rather than 2_800) pushes
        // the rest of the schedule back by its lateness.
        league.stage_start_ts = 3_100;
        assert_eq!(league.next_checkpoint_ts(), 3_700);
        assert_eq!(league.end_ts(), 3_700);
    }

    #[test]
    fn end_ts_is_nominal_in_registration_and_projected_once_live() {
        let mut league = league();
        assert_eq!(league.status, REGISTRATION);
        assert_eq!(league.end_ts(), 3_400);

        // Started 300 s late: the whole schedule shifts by 300.
        league.status = LIVE;
        league.stage_start_ts = 1_300;
        assert_eq!(league.next_checkpoint_ts(), 1_900);
        assert_eq!(league.end_ts(), 3_700);

        // Two checkpoints done, the second 900 s late: two stages remain.
        league.checkpoints_done = 2;
        league.stage_start_ts = 3_400;
        assert_eq!(league.end_ts(), 4_600);

        // A bogus `checkpoints_done` beyond the count does not underflow.
        league.checkpoints_done = 9;
        assert_eq!(league.end_ts(), 3_400);
    }

    #[test]
    fn timestamps_saturate_instead_of_overflowing() {
        let mut league = league();
        league.checkpoint_interval = i64::MAX;
        assert_eq!(league.end_ts(), i64::MAX); // nominal
        league.status = LIVE;
        league.stage_start_ts = 1_000;
        assert_eq!(league.next_checkpoint_ts(), i64::MAX);
        assert_eq!(league.end_ts(), i64::MAX); // projected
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
