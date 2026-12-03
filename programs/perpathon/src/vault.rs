//! Payments out of a league's vault. The vault is the league PDA's associated
//! token account, so only a CPI signed with the league seeds can move funds.

use anchor_lang::prelude::*;
use anchor_spl::token::{transfer_checked, Mint, Token, TokenAccount, TransferChecked};

use crate::{constants::LEAGUE_SEED, state::League};

/// Moves `amount` base units from the league's `vault` to `to`, signed with
/// the league's PDA seeds. The caller has already verified that `vault` and
/// `to` belong to the league's mint, that the vault is owned by the league and
/// that `amount` is owed; it must also have released its borrow of the league
/// account and recorded the payment before calling.
pub fn pay_from_vault<'info>(
    token_program: &Program<'info, Token>,
    league: &AccountLoader<'info, League>,
    mint: &Account<'info, Mint>,
    vault: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    amount: u64,
) -> Result<()> {
    let (creator, league_id, bump) = {
        let league = league.load()?;
        (league.creator, league.league_id, league.bump)
    };
    let league_id = league_id.to_le_bytes();
    let signer_seeds: &[&[u8]] = &[LEAGUE_SEED, creator.as_ref(), &league_id, &[bump]];

    transfer_checked(
        CpiContext::new_with_signer(
            token_program.key(),
            TransferChecked {
                from: vault.to_account_info(),
                mint: mint.to_account_info(),
                to: to.to_account_info(),
                authority: league.to_account_info(),
            },
            &[signer_seeds],
        ),
        amount,
        mint.decimals,
    )
}
