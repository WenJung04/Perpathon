use anchor_lang::prelude::*;
use pyth_lazer_solana_contract::cpi::accounts::VerifyMessage;

use crate::{
    constants::{PYTH_PRO_PROGRAM_ID, PYTH_PRO_STORAGE, PYTH_PRO_TREASURY},
    errors::PerpathonError,
    events::LiquidationEvent,
    math::{equity, is_liquidatable, notional},
    price::{verify_and_read_marks, PriceWindow},
    state::{League, ALIVE, LIVE},
};

/// Permissionless: anyone can liquidate an alive player below maintenance
/// margin, even after the stage has closed (before the checkpoint runs).
#[derive(Accounts)]
pub struct Liquidate<'info> {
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

impl<'info> Liquidate<'info> {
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

pub fn handle_liquidate(ctx: Context<Liquidate>, slot: u8, price_message: Vec<u8>) -> Result<()> {
    let clock = Clock::get()?;
    let mut league = ctx.accounts.league.load_mut()?;
    require!(league.status == LIVE, PerpathonError::NotLive);
    let index = usize::from(slot);
    let player = *league.players.get(index).ok_or(PerpathonError::NotAlive)?;
    require!(player.status == ALIVE, PerpathonError::NotAlive);

    let marks = verify_and_read_marks(
        ctx.accounts.verify_message_accounts(),
        price_message,
        &clock,
        PriceWindow::LIQUIDATE,
        &mut league.last_price_ts_us,
    )?;
    let current_equity = equity(player.cash, &player.positions, &marks)?;
    let current_notional = notional(&player.positions, &marks)?;
    require!(
        is_liquidatable(current_equity, current_notional, league.maint_bps),
        PerpathonError::NotLiquidatable
    );

    let checkpoints_done = league.checkpoints_done;
    league.players[index].liquidate(checkpoints_done);

    emit!(LiquidationEvent {
        league: ctx.accounts.league.key(),
        player: player.owner,
        slot,
        equity: current_equity,
    });
    Ok(())
}
