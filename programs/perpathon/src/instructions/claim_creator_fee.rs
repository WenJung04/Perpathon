use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::{
    errors::PerpathonError,
    math::creator_fee,
    state::{League, FINISHED},
    vault::pay_from_vault,
};

/// The league creator takes their share of the pot once the league is
/// FINISHED. A CANCELLED league pays no fee: buy-ins are refunded in full.
#[derive(Accounts)]
pub struct ClaimCreatorFee<'info> {
    pub creator: Signer<'info>,
    #[account(mut, has_one = creator, has_one = mint)]
    pub league: AccountLoader<'info, League>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = league,
    )]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = mint, token::authority = creator)]
    pub creator_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_claim_creator_fee(ctx: Context<ClaimCreatorFee>) -> Result<()> {
    let fee = {
        let mut league = ctx.accounts.league.load_mut()?;
        require!(league.status == FINISHED, PerpathonError::NotFinished);
        require!(
            league.creator_fee_claimed == 0,
            PerpathonError::AlreadyClaimed
        );
        let fee = creator_fee(league.pot, league.creator_fee_bps);
        require!(fee > 0, PerpathonError::NothingToClaim);
        // Recorded before the transfer, like `claim`.
        league.creator_fee_claimed = 1;
        fee
    };

    pay_from_vault(
        &ctx.accounts.token_program,
        &ctx.accounts.league,
        &ctx.accounts.mint,
        &ctx.accounts.vault,
        &ctx.accounts.creator_token,
        fee,
    )
}
