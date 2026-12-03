use anchor_lang::prelude::*;
use pyth_solana_receiver_sdk::price_update::PriceUpdateV2;

use crate::{
    constants::{
        ACTIVE_STAGE_NOTIONAL_E6, BTC_PRICE_FEED, ETH_PRICE_FEED, MAX_PLAYERS, NUM_MARKETS,
        SOL_PRICE_FEED,
    },
    errors::PerpathonError,
    math::{equity, is_liquidatable, notional, select_cuts, Position, RankEntry},
    price::read_marks,
    state::{League, ALIVE, CUT, FINISHED, LIVE, SURVIVOR},
};

/// Permissionless: anyone can close a stage once its time is up. The last
/// checkpoint also finishes the league.
#[derive(Accounts)]
pub struct RunCheckpoint<'info> {
    pub cranker: Signer<'info>,
    #[account(mut)]
    pub league: AccountLoader<'info, League>,
    /// SOL/USD, BTC/USD and ETH/USD Pyth updates: only the pinned push-oracle
    /// feed accounts. `Account` checks that the Pyth Receiver owns them;
    /// `read_marks` checks feed, age and verification.
    #[account(address = SOL_PRICE_FEED @ PerpathonError::WrongPriceFeed)]
    pub sol_price: Account<'info, PriceUpdateV2>,
    #[account(address = BTC_PRICE_FEED @ PerpathonError::WrongPriceFeed)]
    pub btc_price: Account<'info, PriceUpdateV2>,
    #[account(address = ETH_PRICE_FEED @ PerpathonError::WrongPriceFeed)]
    pub eth_price: Account<'info, PriceUpdateV2>,
}

/// Closes the current stage at the current marks:
/// 1. alive players below maintenance margin are liquidated;
/// 2. the rest are ranked and `select_cuts` picks who is cut (the idle and
///    the bottom of the active; active means at least
///    `ACTIVE_STAGE_NOTIONAL_E6` traded in the stage);
/// 3. the stage counter advances, the survivors' `stage_notional` resets and
///    the next stage starts now (`stage_start_ts`);
/// 4. after the last checkpoint every player still alive is a survivor
///    holding their final equity, and the league is FINISHED.
pub fn handle_run_checkpoint(ctx: Context<RunCheckpoint>) -> Result<()> {
    let clock = Clock::get()?;
    let mut league = ctx.accounts.league.load_mut()?;
    require!(league.status == LIVE, PerpathonError::NotLive);
    require!(
        clock.unix_timestamp >= league.next_checkpoint_ts(),
        PerpathonError::CheckpointNotDue
    );

    let marks = read_marks(
        &ctx.accounts.sol_price,
        &ctx.accounts.btc_price,
        &ctx.accounts.eth_price,
        &clock,
    )?;
    let checkpoint = league.checkpoints_done;
    let maint_bps = league.maint_bps;
    let cut_bps = league.cut_bps;
    let joined = usize::from(league.player_count);

    // Equity and notional are computed once per alive player; the survivors'
    // equities double as the ranking input and the final equities.
    let mut standing = [RankEntry {
        slot: 0,
        equity: 0,
        active: false,
        join_index: 0,
    }; MAX_PLAYERS];
    let mut ranked = 0;
    for (index, slot) in league.players.iter_mut().take(joined).enumerate() {
        if slot.status != ALIVE {
            continue;
        }
        let current_equity = equity(slot.cash, &slot.positions, &marks)?;
        let current_notional = notional(&slot.positions, &marks)?;
        if is_liquidatable(current_equity, current_notional, maint_bps) {
            slot.liquidate(checkpoint);
        } else {
            standing[ranked] = RankEntry {
                slot: u8::try_from(index).map_err(|_| PerpathonError::MathOverflow)?,
                equity: current_equity,
                active: slot.stage_notional >= ACTIVE_STAGE_NOTIONAL_E6,
                join_index: slot.join_index,
            };
            ranked += 1;
        }
    }
    let standing = &standing[..ranked];

    for cut in select_cuts(standing, cut_bps) {
        let slot = league
            .players
            .get_mut(usize::from(cut))
            .ok_or(PerpathonError::NotAlive)?;
        slot.status = CUT;
        slot.out_at_checkpoint = checkpoint;
    }

    let checkpoints_done = checkpoint
        .checked_add(1)
        .ok_or(PerpathonError::MathOverflow)?;
    let finished = checkpoints_done == league.num_checkpoints;
    let mut total_final_equity: u64 = 0;
    for entry in standing {
        let slot = league
            .players
            .get_mut(usize::from(entry.slot))
            .ok_or(PerpathonError::NotAlive)?;
        if slot.status != ALIVE {
            continue; // cut just now
        }
        slot.stage_notional = 0;
        if finished {
            // Equity of a player above maintenance margin is positive.
            let final_equity =
                u64::try_from(entry.equity).map_err(|_| PerpathonError::MathOverflow)?;
            total_final_equity = total_final_equity
                .checked_add(final_equity)
                .ok_or(PerpathonError::MathOverflow)?;
            // The positions are closed at the final marks.
            slot.final_equity = entry.equity;
            slot.cash = entry.equity;
            slot.positions = [Position { size: 0, entry: 0 }; NUM_MARKETS];
            slot.status = SURVIVOR;
        }
    }

    league.checkpoints_done = checkpoints_done;
    if finished {
        league.total_final_equity = total_final_equity;
        league.status = FINISHED;
    } else {
        // The next stage runs a full interval from now, however late this
        // crank is: a late keeper delays the league, it does not shorten or
        // remove a trading window (and so cannot idle-cut everyone).
        league.stage_start_ts = clock.unix_timestamp;
    }
    Ok(())
}
