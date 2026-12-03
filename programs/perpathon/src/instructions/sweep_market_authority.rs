use anchor_lang::{
    prelude::*,
    system_program::{self, Transfer},
};
use anchor_spl::token::{transfer_checked, Mint, Token, TokenAccount, TransferChecked};

use crate::{
    constants::MARKET_AUTH_SEED,
    errors::PerpathonError,
    state::{League, CANCELLED, FINISHED},
};

/// The league creator collects what the `market_authority` PDA holds: the
/// pm-AMM creator fees (its share of every spectator swap, paid into its
/// token account) at any time, and the SOL left of the market budget once the
/// league is FINISHED or CANCELLED.
#[derive(Accounts)]
pub struct SweepMarketAuthority<'info> {
    /// Receives the SOL.
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(has_one = creator @ PerpathonError::Unauthorized, has_one = mint)]
    pub league: AccountLoader<'info, League>,
    /// Data-less PDA: signs both transfers.
    #[account(
        mut,
        seeds = [MARKET_AUTH_SEED, league.key().as_ref()],
        bump = league.load()?.auth_bump,
    )]
    pub market_authority: SystemAccount<'info>,
    pub mint: Account<'info, Mint>,
    /// The market authority's token account that collects the fees (its
    /// associated mUSDC account). Omit it to sweep only SOL.
    #[account(mut, token::mint = mint, token::authority = market_authority)]
    pub source: Option<Account<'info, TokenAccount>>,
    /// Receives the fees.
    #[account(mut, token::mint = mint, token::authority = creator)]
    pub creator_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Moves the whole balance of `source` to `creator_token`, in any status.
/// If the league is FINISHED or CANCELLED, also moves every lamport of the
/// market authority to the creator; before that the SOL stays, as it pays for
/// new spectator markets, and the call moves only fees. Settling a market
/// needs no SOL, so `resolve_spectator_market` still works with the market
/// authority emptied.
pub fn handle_sweep_market_authority(ctx: Context<SweepMarketAuthority>) -> Result<()> {
    let (status, auth_bump) = {
        let league = ctx.accounts.league.load()?;
        (league.status, league.auth_bump)
    };
    let league_key = ctx.accounts.league.key();
    let bump = [auth_bump];
    let signer_seeds: &[&[&[u8]]] = &[&[MARKET_AUTH_SEED, league_key.as_ref(), &bump]];
    let accounts = &ctx.accounts;

    if let Some(source) = &accounts.source {
        if source.amount > 0 {
            transfer_checked(
                CpiContext::new_with_signer(
                    accounts.token_program.key(),
                    TransferChecked {
                        from: source.to_account_info(),
                        mint: accounts.mint.to_account_info(),
                        to: accounts.creator_token.to_account_info(),
                        authority: accounts.market_authority.to_account_info(),
                    },
                    signer_seeds,
                ),
                source.amount,
                accounts.mint.decimals,
            )?;
        }
    }

    let lamports = accounts.market_authority.lamports();
    if (status == FINISHED || status == CANCELLED) && lamports > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                accounts.system_program.key(),
                Transfer {
                    from: accounts.market_authority.to_account_info(),
                    to: accounts.creator.to_account_info(),
                },
                signer_seeds,
            ),
            lamports,
        )?;
    }
    Ok(())
}
