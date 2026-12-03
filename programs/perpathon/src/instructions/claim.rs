use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::{
    errors::PerpathonError,
    events::ClaimEvent,
    math::{distributable, equal_share, payout},
    state::{League, CANCELLED, FINISHED, SURVIVOR},
    vault::pay_from_vault,
};

/// A player takes what the league owes them: their share of the pot once it
/// is FINISHED, or their buy-in back if it was CANCELLED.
#[derive(Accounts)]
pub struct Claim<'info> {
    pub player: Signer<'info>,
    #[account(mut, has_one = mint)]
    pub league: AccountLoader<'info, League>,
    pub mint: Account<'info, Mint>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = league,
    )]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = mint, token::authority = player)]
    pub player_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// What the league owes the player in slot `index`, in mint base units.
/// `AlreadyClaimed` after a payment, `NothingToClaim` when nothing is owed:
/// the league is not over, or the player is out, or the share rounds to zero.
///
/// Across all players the amounts add up to at most the distributable pot:
/// survivors get floored pro-rata shares of it, and with no survivors every
/// joined player gets a floored equal share. The flooring leaves rounding
/// dust (under one base unit per claimant) in the vault, where it stays.
fn amount_owed(league: &League, index: usize) -> Result<u64> {
    let slot = &league.players[index];
    require!(slot.claimed == 0, PerpathonError::AlreadyClaimed);

    let owed = match league.status {
        CANCELLED => league.buy_in,
        FINISHED => {
            let pool = distributable(league.pot, league.creator_fee_bps);
            if league.total_final_equity == 0 {
                // Nobody survived, so every joined player shares equally.
                equal_share(pool, league.player_count)
            } else if slot.status == SURVIVOR {
                let final_equity =
                    u64::try_from(slot.final_equity).map_err(|_| PerpathonError::MathOverflow)?;
                payout(pool, final_equity, league.total_final_equity)
            } else {
                0
            }
        }
        _ => 0,
    };
    require!(owed > 0, PerpathonError::NothingToClaim);
    Ok(owed)
}

pub fn handle_claim(ctx: Context<Claim>) -> Result<()> {
    let amount = {
        let mut league = ctx.accounts.league.load_mut()?;
        let index = league
            .slot_of(&ctx.accounts.player.key())
            .ok_or(PerpathonError::NothingToClaim)?;
        let amount = amount_owed(&league, index)?;
        // Recorded before the transfer: a failed transfer reverts it, and
        // nothing can claim twice.
        league.players[index].claimed = 1;
        amount
    };

    pay_from_vault(
        &ctx.accounts.token_program,
        &ctx.accounts.league,
        &ctx.accounts.mint,
        &ctx.accounts.vault,
        &ctx.accounts.player_token,
        amount,
    )?;

    emit!(ClaimEvent {
        league: ctx.accounts.league.key(),
        player: ctx.accounts.player.key(),
        amount,
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use bytemuck::Zeroable;

    use super::*;
    use crate::state::{ALIVE, CUT, LIVE};

    const POT: u64 = 40_000_000;

    /// A league of 4 whose pot is `POT`, 5% creator fee (pool 38_000_000).
    fn league(status: u8) -> League {
        let mut league = League::zeroed();
        league.status = status;
        league.player_count = 4;
        league.buy_in = POT / 4;
        league.pot = POT;
        league.creator_fee_bps = 500;
        for slot in &mut league.players[..4] {
            slot.status = ALIVE;
        }
        league
    }

    fn assert_err(res: Result<u64>, want: PerpathonError) {
        match res.unwrap_err() {
            Error::AnchorError(e) => assert_eq!(e.error_code_number, u32::from(want)),
            other => panic!("unexpected error: {other:?}"),
        }
    }

    #[test]
    fn survivors_split_the_pool_pro_rata() {
        let mut league = league(FINISHED);
        league.total_final_equity = 3_000;
        league.players[0].status = SURVIVOR;
        league.players[0].final_equity = 2_000;
        league.players[1].status = SURVIVOR;
        league.players[1].final_equity = 1_000;
        league.players[2].status = CUT;
        let first = amount_owed(&league, 0).unwrap();
        let second = amount_owed(&league, 1).unwrap();
        assert_eq!((first, second), (25_333_333, 12_666_666));
        assert!(first + second <= 38_000_000);
        assert_err(amount_owed(&league, 2), PerpathonError::NothingToClaim);
    }

    #[test]
    fn no_survivors_everyone_gets_an_equal_share() {
        let league = league(FINISHED);
        for index in 0..4 {
            assert_eq!(amount_owed(&league, index).unwrap(), 9_500_000);
        }
    }

    #[test]
    fn cancelled_refunds_the_buy_in() {
        let league = league(CANCELLED);
        assert_eq!(amount_owed(&league, 3).unwrap(), 10_000_000);
    }

    #[test]
    fn not_over_or_already_paid_is_refused() {
        let mut league = league(LIVE);
        assert_err(amount_owed(&league, 0), PerpathonError::NothingToClaim);
        league.status = FINISHED;
        league.players[0].claimed = 1;
        assert_err(amount_owed(&league, 0), PerpathonError::AlreadyClaimed);
        // A share that rounds to nothing is not a claim.
        league.players[1].status = SURVIVOR;
        league.players[1].final_equity = 1;
        league.total_final_equity = u64::MAX;
        assert_err(amount_owed(&league, 1), PerpathonError::NothingToClaim);
    }
}
