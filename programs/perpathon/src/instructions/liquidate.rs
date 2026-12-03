use anchor_lang::prelude::*;
use pyth_solana_receiver_sdk::price_update::PriceUpdateV2;

use crate::{
    constants::NUM_MARKETS,
    errors::PerpathonError,
    math::{equity, is_liquidatable, notional, Position},
    price::read_marks,
    state::{League, ALIVE, LIQUIDATED, LIVE},
};

/// Permissionless: anyone can liquidate an alive player below maintenance
/// margin, even after the stage has closed (before the checkpoint runs).
#[derive(Accounts)]
pub struct Liquidate<'info> {
    pub cranker: Signer<'info>,
    #[account(mut)]
    pub league: AccountLoader<'info, League>,
    /// SOL/USD, BTC/USD and ETH/USD Pyth updates. `Account` checks that the
    /// Pyth Receiver owns them; `read_marks` checks feed, age and verification.
    pub sol_price: Account<'info, PriceUpdateV2>,
    pub btc_price: Account<'info, PriceUpdateV2>,
    pub eth_price: Account<'info, PriceUpdateV2>,
}

pub fn handle_liquidate(ctx: Context<Liquidate>, slot: u8) -> Result<()> {
    let clock = Clock::get()?;
    let mut league = ctx.accounts.league.load_mut()?;
    require!(league.status == LIVE, PerpathonError::NotLive);
    let index = usize::from(slot);
    let player = *league.players.get(index).ok_or(PerpathonError::NotAlive)?;
    require!(player.status == ALIVE, PerpathonError::NotAlive);

    let marks = read_marks(
        &ctx.accounts.sol_price,
        &ctx.accounts.btc_price,
        &ctx.accounts.eth_price,
        &clock,
    )?;
    let current_equity = equity(player.cash, &player.positions, &marks)?;
    let current_notional = notional(&player.positions, &marks)?;
    require!(
        is_liquidatable(current_equity, current_notional, league.maint_bps),
        PerpathonError::NotLiquidatable
    );

    // The player is out: the position is closed and the chips are gone.
    let checkpoints_done = league.checkpoints_done;
    let slot = &mut league.players[index];
    slot.status = LIQUIDATED;
    slot.out_at_checkpoint = checkpoints_done;
    slot.positions = [Position { size: 0, entry: 0 }; NUM_MARKETS];
    slot.cash = 0;
    Ok(())
}
