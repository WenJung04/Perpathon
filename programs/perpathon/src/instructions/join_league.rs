use anchor_lang::prelude::*;
use anchor_spl::token::{transfer_checked, Mint, Token, TokenAccount, TransferChecked};

use crate::{
    constants::{MAX_PLAYERS, START_CHIPS_E6},
    errors::PerpathonError,
    state::{League, ALIVE, REGISTRATION},
};

#[derive(Accounts)]
pub struct JoinLeague<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut, has_one = mint)]
    pub league: AccountLoader<'info, League>,
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = player)]
    pub player_token: Account<'info, TokenAccount>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = league,
    )]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_join_league(ctx: Context<JoinLeague>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let player = ctx.accounts.player.key();

    let buy_in = {
        let mut league = ctx.accounts.league.load_mut()?;
        require!(
            league.status == REGISTRATION && now < league.start_ts,
            PerpathonError::RegistrationClosed
        );
        require!(
            league.slot_of(&player).is_none(),
            PerpathonError::AlreadyJoined
        );
        require!(
            usize::from(league.player_count) < MAX_PLAYERS,
            PerpathonError::LeagueFull
        );

        let join_index = league.player_count;
        let buy_in = league.buy_in;
        league.pot = league
            .pot
            .checked_add(buy_in)
            .ok_or(PerpathonError::MathOverflow)?;
        league.player_count = join_index
            .checked_add(1)
            .ok_or(PerpathonError::MathOverflow)?;

        let slot = &mut league.players[usize::from(join_index)];
        slot.owner = player;
        slot.cash = START_CHIPS_E6;
        slot.status = ALIVE;
        slot.join_index = join_index;
        buy_in
    };

    transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.player_token.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.player.to_account_info(),
            },
        ),
        buy_in,
        ctx.accounts.mint.decimals,
    )
}
