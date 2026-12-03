use anchor_lang::prelude::*;
use anchor_spl::token::Token;

use crate::{
    constants::{
        MARKET_AUTH_SEED, MAX_FEATURED, PM_AMM_MIN_DURATION_SECS, TOKEN_METADATA_PROGRAM_ID,
    },
    errors::PerpathonError,
    pm_amm::{self, program::PmAmm},
    state::{League, ALIVE, LIVE, REGISTRATION},
};

/// The league creator opens a pm-AMM binary market on a featured player
/// surviving to the finish. The `market_authority` PDA signs as the market's
/// authority (so only this program can settle it) and pays the rent from the
/// league's SOL budget. pm-AMM creates the market accounts at PDAs of
/// `market_id` and checks their addresses; Metaplex checks the metadata PDAs.
#[derive(Accounts)]
pub struct CreateSpectatorMarket<'info> {
    pub creator: Signer<'info>,
    #[account(mut, has_one = creator @ PerpathonError::Unauthorized)]
    pub league: AccountLoader<'info, League>,
    /// Data-less PDA: the market's authority and rent payer.
    #[account(
        mut,
        seeds = [MARKET_AUTH_SEED, league.key().as_ref()],
        bump = league.load()?.auth_bump,
    )]
    pub market_authority: SystemAccount<'info>,
    /// CHECK: created by pm-AMM at its PDA `["market", market_id]`.
    #[account(mut)]
    pub market: UncheckedAccount<'info>,
    /// CHECK: must be the league's mint, so bets use the buy-in token; pm-AMM
    /// checks that it is a mint.
    #[account(address = league.load()?.mint)]
    pub collateral_mint: UncheckedAccount<'info>,
    /// CHECK: created by pm-AMM at its PDA `["yes_mint", market]`.
    #[account(mut)]
    pub yes_mint: UncheckedAccount<'info>,
    /// CHECK: created by pm-AMM at its PDA `["no_mint", market]`.
    #[account(mut)]
    pub no_mint: UncheckedAccount<'info>,
    /// CHECK: the market's collateral vault, created by pm-AMM at its PDA
    /// `["vault", market]`.
    #[account(mut)]
    pub pm_vault: UncheckedAccount<'info>,
    /// CHECK: metadata PDA of the YES mint, created and checked by Metaplex.
    #[account(mut)]
    pub yes_metadata: UncheckedAccount<'info>,
    /// CHECK: metadata PDA of the NO mint, created and checked by Metaplex.
    #[account(mut)]
    pub no_metadata: UncheckedAccount<'info>,
    /// CHECK: the Metaplex Token Metadata program (address checked).
    #[account(address = TOKEN_METADATA_PROGRAM_ID)]
    pub token_metadata_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
    pub pm_amm_program: Program<'info, PmAmm>,
}

/// Checks that the league is in registration or live, that `slot` is a
/// featured (`< MAX_FEATURED`), occupied slot whose player is still alive and
/// has no market yet, and that the league is due to end more than pm-AMM's
/// minimum duration from now. Then
/// creates the market, closing at the league's expected end and named
/// `PRP{league_id}-S{slot}`, and records it in the slot.
pub fn handle_create_spectator_market(
    ctx: Context<CreateSpectatorMarket>,
    slot: u8,
    market_id: u64,
    initial_price_bps: u16,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let (end_ts, name, auth_bump) = {
        let league = ctx.accounts.league.load()?;
        require!(
            league.status == REGISTRATION || league.status == LIVE,
            PerpathonError::NotLive
        );
        require!(
            slot < MAX_FEATURED && slot < league.player_count,
            PerpathonError::NotFeatured
        );
        // A player already out (liquidated or cut) could only settle NO.
        require!(
            league.players[usize::from(slot)].status == ALIVE,
            PerpathonError::NotAlive
        );
        require!(
            league.players[usize::from(slot)].spectator_market == Pubkey::default(),
            PerpathonError::MarketExists
        );
        // Nominal in registration, projected from the current stage once live.
        let end_ts = league.end_ts();
        require!(
            end_ts > now.saturating_add(PM_AMM_MIN_DURATION_SECS),
            PerpathonError::InvalidParams
        );
        let name = format!("PRP{}-S{}", league.league_id, slot);
        (end_ts, name, league.auth_bump)
    };

    let league_key = ctx.accounts.league.key();
    let bump = [auth_bump];
    let signer_seeds: &[&[&[u8]]] = &[&[MARKET_AUTH_SEED, league_key.as_ref(), &bump]];
    let accounts = &ctx.accounts;
    let cpi_accounts = pm_amm::cpi::accounts::InitializeMarket {
        authority: accounts.market_authority.to_account_info(),
        market: accounts.market.to_account_info(),
        collateral_mint: accounts.collateral_mint.to_account_info(),
        yes_mint: accounts.yes_mint.to_account_info(),
        no_mint: accounts.no_mint.to_account_info(),
        vault: accounts.pm_vault.to_account_info(),
        yes_metadata: accounts.yes_metadata.to_account_info(),
        no_metadata: accounts.no_metadata.to_account_info(),
        token_metadata_program: accounts.token_metadata_program.to_account_info(),
        system_program: accounts.system_program.to_account_info(),
        token_program: accounts.token_program.to_account_info(),
        rent: accounts.rent.to_account_info(),
    };
    pm_amm::cpi::initialize_market(
        CpiContext::new_with_signer(pm_amm::ID, cpi_accounts, signer_seeds),
        market_id,
        end_ts,
        name,
        initial_price_bps,
    )?;

    ctx.accounts.league.load_mut()?.players[usize::from(slot)].spectator_market =
        ctx.accounts.market.key();
    Ok(())
}
