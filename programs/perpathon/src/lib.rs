use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod math;
pub mod spike;

pub use spike::*;

declare_id!("2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq");

declare_program!(pm_amm);

#[program]
pub mod perpathon {
    use super::*;

    /// Test A spike: create a pm-AMM market with the `spike_auth` PDA as authority.
    pub fn spike_create_market(
        ctx: Context<SpikeCreateMarket>,
        market_id: u64,
        end_ts: i64,
        initial_price_bps: u16,
    ) -> Result<()> {
        spike::create_market(ctx, market_id, end_ts, initial_price_bps)
    }

    /// Test A spike: resolve a spike market, signed by the `spike_auth` PDA.
    pub fn spike_resolve_market(ctx: Context<SpikeResolveMarket>, yes: bool) -> Result<()> {
        spike::resolve_market(ctx, yes)
    }
}
