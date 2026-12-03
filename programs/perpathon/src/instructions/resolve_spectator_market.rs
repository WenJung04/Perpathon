use anchor_lang::prelude::*;

use crate::{
    constants::MARKET_AUTH_SEED,
    errors::PerpathonError,
    pm_amm::{self, program::PmAmm, types::Side},
    state::{League, CANCELLED, FINISHED, SURVIVOR},
};

/// Permissionless: anyone settles a featured player's spectator market once
/// the league is over, from league state alone, with no admin or vote. The
/// `market_authority` PDA signs, as the only resolver pm-AMM accepts.
#[derive(Accounts)]
pub struct ResolveSpectatorMarket<'info> {
    pub cranker: Signer<'info>,
    pub league: AccountLoader<'info, League>,
    /// Data-less PDA: the market's authority.
    #[account(
        seeds = [MARKET_AUTH_SEED, league.key().as_ref()],
        bump = league.load()?.auth_bump,
    )]
    pub market_authority: SystemAccount<'info>,
    /// CHECK: must be the market stored in the slot (checked in the handler);
    /// pm-AMM checks that it is a market whose authority signed.
    #[account(mut)]
    pub market: UncheckedAccount<'info>,
    pub pm_amm_program: Program<'info, PmAmm>,
}

/// YES if the player in `slot` is a survivor of a FINISHED league, otherwise
/// NO. A CANCELLED league never ran, so nobody survived to the finish: NO.
/// pm-AMM also requires the market to have ended.
pub fn handle_resolve_spectator_market(
    ctx: Context<ResolveSpectatorMarket>,
    slot: u8,
) -> Result<()> {
    let (winning_side, auth_bump) = {
        let league = ctx.accounts.league.load()?;
        require!(
            league.status == FINISHED || league.status == CANCELLED,
            PerpathonError::NotFinished
        );
        let player = league
            .players
            .get(usize::from(slot))
            .filter(|player| player.spectator_market != Pubkey::default())
            .ok_or(PerpathonError::NotFeatured)?;
        require_keys_eq!(
            ctx.accounts.market.key(),
            player.spectator_market,
            PerpathonError::WrongMarket
        );
        let survived = league.status == FINISHED && player.status == SURVIVOR;
        let side = if survived { Side::Yes } else { Side::No };
        (side, league.auth_bump)
    };

    let league_key = ctx.accounts.league.key();
    let bump = [auth_bump];
    let signer_seeds: &[&[&[u8]]] = &[&[MARKET_AUTH_SEED, league_key.as_ref(), &bump]];
    let cpi_accounts = pm_amm::cpi::accounts::ResolveMarket {
        signer: ctx.accounts.market_authority.to_account_info(),
        market: ctx.accounts.market.to_account_info(),
    };
    pm_amm::cpi::resolve_market(
        CpiContext::new_with_signer(pm_amm::ID, cpi_accounts, signer_seeds),
        winning_side,
    )
}
