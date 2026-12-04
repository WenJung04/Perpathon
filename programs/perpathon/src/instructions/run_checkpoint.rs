use anchor_lang::prelude::*;
use pyth_lazer_solana_contract::cpi::accounts::VerifyMessage;

use crate::{
    constants::{
        ACTIVE_STAGE_NOTIONAL_E6, MAX_PLAYERS, PYTH_PRO_PROGRAM_ID, PYTH_PRO_STORAGE,
        PYTH_PRO_TREASURY,
    },
    errors::PerpathonError,
    events::CheckpointEvent,
    math::{equity, is_liquidatable, notional, select_cuts, RankEntry},
    price::{verify_and_read_marks, PriceWindow},
    state::{League, ALIVE, FINISHED, LIVE},
};

/// Permissionless: anyone can close a stage once its time is up. The last
/// checkpoint also finishes the league.
#[derive(Accounts)]
pub struct RunCheckpoint<'info> {
    /// Pays the Pyth Pro verification fee, hence writable.
    #[account(mut)]
    pub cranker: Signer<'info>,
    #[account(mut)]
    pub league: AccountLoader<'info, League>,
    /// CHECK: the Pyth Pro verifier program, pinned; `price_message` is
    /// verified by CPI to it (see `price.rs`).
    #[account(address = PYTH_PRO_PROGRAM_ID @ PerpathonError::WrongPriceFeed)]
    pub pyth_pro_program: UncheckedAccount<'info>,
    /// CHECK: the Pro storage (trusted signers), pinned; the Pro program
    /// checks it too.
    #[account(address = PYTH_PRO_STORAGE @ PerpathonError::WrongPriceFeed)]
    pub pyth_pro_storage: UncheckedAccount<'info>,
    /// CHECK: the treasury the storage names, pinned; receives the Pro fee.
    #[account(mut, address = PYTH_PRO_TREASURY @ PerpathonError::WrongPriceFeed)]
    pub pyth_pro_treasury: UncheckedAccount<'info>,
    /// CHECK: the instructions sysvar, by address.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

impl<'info> RunCheckpoint<'info> {
    fn verify_message_accounts(&self) -> VerifyMessage<'info> {
        VerifyMessage {
            payer: self.cranker.to_account_info(),
            storage: self.pyth_pro_storage.to_account_info(),
            treasury: self.pyth_pro_treasury.to_account_info(),
            system_program: self.system_program.to_account_info(),
            instructions_sysvar: self.instructions_sysvar.to_account_info(),
        }
    }
}

/// Closes the current stage at the current marks:
/// 1. alive players below maintenance margin are liquidated;
/// 2. the rest are ranked and `select_cuts` picks who is cut (the idle and
///    the bottom of the active; active means at least
///    `ACTIVE_STAGE_NOTIONAL_E6` traded in the stage). A cut player leaves
///    with their equity at these marks as chips and final equity;
/// 3. the stage counter advances, the survivors' `stage_notional` resets and
///    the next stage starts now (`stage_start_ts`);
/// 4. after the last checkpoint every player still alive is a survivor
///    holding their final equity, and the league is FINISHED.
///
/// Emits a `CheckpointEvent`.
pub fn handle_run_checkpoint(ctx: Context<RunCheckpoint>, price_message: Vec<u8>) -> Result<()> {
    let clock = Clock::get()?;
    let mut league = ctx.accounts.league.load_mut()?;
    require!(league.status == LIVE, PerpathonError::NotLive);
    require!(
        clock.unix_timestamp >= league.next_checkpoint_ts(),
        PerpathonError::CheckpointNotDue
    );

    // The cut is marked at a price from the deadline on.
    let window = PriceWindow::checkpoint(league.next_checkpoint_ts());
    let marks = verify_and_read_marks(
        ctx.accounts.verify_message_accounts(),
        price_message,
        &clock,
        window,
        &mut league.last_price_ts_us,
    )?;
    let checkpoint = league.checkpoints_done;
    let maint_bps = league.maint_bps;
    let cut_bps = league.cut_bps;
    let joined = usize::from(league.player_count);

    // Equity and notional are computed once per alive player; the equities
    // of the ranked players double as the ranking input and the equity they
    // leave with (cut) or finish with (survivors).
    let mut standing = [RankEntry {
        slot: 0,
        equity: 0,
        active: false,
        join_index: 0,
    }; MAX_PLAYERS];
    let mut ranked = 0;
    let mut liquidated = Vec::new();
    for (index, slot) in league.players.iter_mut().take(joined).enumerate() {
        if slot.status != ALIVE {
            continue;
        }
        let slot_index = u8::try_from(index).map_err(|_| PerpathonError::MathOverflow)?;
        let current_equity = equity(slot.cash, &slot.positions, &marks)?;
        let current_notional = notional(&slot.positions, &marks)?;
        if is_liquidatable(current_equity, current_notional, maint_bps) {
            slot.liquidate(checkpoint);
            liquidated.push(slot_index);
        } else {
            standing[ranked] = RankEntry {
                slot: slot_index,
                equity: current_equity,
                active: slot.stage_notional >= ACTIVE_STAGE_NOTIONAL_E6,
                join_index: slot.join_index,
            };
            ranked += 1;
        }
    }
    let standing = &standing[..ranked];

    let cuts = select_cuts(standing, cut_bps);
    let mut is_cut = [false; MAX_PLAYERS];
    for cut in &cuts {
        *is_cut
            .get_mut(usize::from(*cut))
            .ok_or(PerpathonError::NotAlive)? = true;
    }

    let checkpoints_done = checkpoint
        .checked_add(1)
        .ok_or(PerpathonError::MathOverflow)?;
    let finished = checkpoints_done == league.num_checkpoints;
    let mut total_final_equity: u64 = 0;
    for entry in standing {
        let index = usize::from(entry.slot);
        let slot = league
            .players
            .get_mut(index)
            .ok_or(PerpathonError::NotAlive)?;
        if is_cut[index] {
            slot.cut(checkpoint, entry.equity);
            continue;
        }
        slot.stage_notional = 0;
        if finished {
            // Equity of a player above maintenance margin is positive.
            let final_equity =
                u64::try_from(entry.equity).map_err(|_| PerpathonError::MathOverflow)?;
            total_final_equity = total_final_equity
                .checked_add(final_equity)
                .ok_or(PerpathonError::MathOverflow)?;
            slot.survive(entry.equity);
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

    emit!(CheckpointEvent {
        league: ctx.accounts.league.key(),
        index: checkpoint,
        marks,
        cut: cuts,
        liquidated,
        finished,
    });
    Ok(())
}
