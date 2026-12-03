use anchor_lang::prelude::*;

use crate::{
    constants::MIN_PLAYERS,
    errors::PerpathonError,
    state::{League, CANCELLED, LIVE, REGISTRATION},
};

/// Permissionless: anyone can start a league once `start_ts` has passed.
#[derive(Accounts)]
pub struct StartLeague<'info> {
    #[account(mut)]
    pub league: AccountLoader<'info, League>,
}

pub fn handle_start_league(ctx: Context<StartLeague>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let mut league = ctx.accounts.league.load_mut()?;
    require!(
        league.status == REGISTRATION,
        PerpathonError::AlreadyStarted
    );
    require!(now >= league.start_ts, PerpathonError::TooEarly);

    league.status = if league.player_count >= MIN_PLAYERS {
        LIVE
    } else {
        CANCELLED
    };
    Ok(())
}
