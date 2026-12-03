//! Test A spike: the `spike_auth` PDA creates and resolves a pm-AMM market
//! through CPI. Task 8 replaces this module with the spectator-market
//! instructions.

use anchor_lang::prelude::*;

use crate::pm_amm::{self, program::PmAmm, types::Side};

pub const SPIKE_AUTH_SEED: &[u8] = b"spike_auth";
pub const SPIKE_MARKET_NAME: &str = "PRP-SPIKE";

#[derive(Accounts)]
pub struct SpikeCreateMarket<'info> {
    /// Data-less, system-owned PDA: pm-AMM market authority and rent payer.
    #[account(mut, seeds = [SPIKE_AUTH_SEED], bump)]
    pub spike_auth: SystemAccount<'info>,
    /// CHECK: created and validated by pm-AMM (PDA `["market", market_id]`).
    #[account(mut)]
    pub market: UncheckedAccount<'info>,
    /// CHECK: validated by pm-AMM (any SPL mint).
    pub collateral_mint: UncheckedAccount<'info>,
    /// CHECK: created by pm-AMM (PDA `["yes_mint", market]`).
    #[account(mut)]
    pub yes_mint: UncheckedAccount<'info>,
    /// CHECK: created by pm-AMM (PDA `["no_mint", market]`).
    #[account(mut)]
    pub no_mint: UncheckedAccount<'info>,
    /// CHECK: created by pm-AMM (PDA `["vault", market]`).
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: Metaplex metadata PDA, created by pm-AMM through CPI.
    #[account(mut)]
    pub yes_metadata: UncheckedAccount<'info>,
    /// CHECK: Metaplex metadata PDA, created by pm-AMM through CPI.
    #[account(mut)]
    pub no_metadata: UncheckedAccount<'info>,
    /// CHECK: address checked by pm-AMM.
    pub token_metadata_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: address checked by pm-AMM.
    pub token_program: UncheckedAccount<'info>,
    pub rent: Sysvar<'info, Rent>,
    pub pm_amm_program: Program<'info, PmAmm>,
}

#[derive(Accounts)]
pub struct SpikeResolveMarket<'info> {
    #[account(seeds = [SPIKE_AUTH_SEED], bump)]
    pub spike_auth: SystemAccount<'info>,
    /// CHECK: pm-AMM checks `market.authority == signer`.
    #[account(mut)]
    pub market: UncheckedAccount<'info>,
    pub pm_amm_program: Program<'info, PmAmm>,
}

pub fn create_market(
    ctx: Context<SpikeCreateMarket>,
    market_id: u64,
    end_ts: i64,
    initial_price_bps: u16,
) -> Result<()> {
    let bump = [ctx.bumps.spike_auth];
    let signer_seeds: &[&[&[u8]]] = &[&[SPIKE_AUTH_SEED, &bump]];
    let accounts = &ctx.accounts;
    let cpi_accounts = pm_amm::cpi::accounts::InitializeMarket {
        authority: accounts.spike_auth.to_account_info(),
        market: accounts.market.to_account_info(),
        collateral_mint: accounts.collateral_mint.to_account_info(),
        yes_mint: accounts.yes_mint.to_account_info(),
        no_mint: accounts.no_mint.to_account_info(),
        vault: accounts.vault.to_account_info(),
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
        SPIKE_MARKET_NAME.to_string(),
        initial_price_bps,
    )
}

pub fn resolve_market(ctx: Context<SpikeResolveMarket>, yes: bool) -> Result<()> {
    let bump = [ctx.bumps.spike_auth];
    let signer_seeds: &[&[&[u8]]] = &[&[SPIKE_AUTH_SEED, &bump]];
    let cpi_accounts = pm_amm::cpi::accounts::ResolveMarket {
        signer: ctx.accounts.spike_auth.to_account_info(),
        market: ctx.accounts.market.to_account_info(),
    };
    let side = if yes { Side::Yes } else { Side::No };
    pm_amm::cpi::resolve_market(
        CpiContext::new_with_signer(pm_amm::ID, cpi_accounts, signer_seeds),
        side,
    )
}
