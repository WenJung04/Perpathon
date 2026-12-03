use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod instructions;
pub mod math;
pub mod price;
pub mod spike;
pub mod state;
pub mod vault;

pub use instructions::*;
pub use spike::*;

declare_id!("2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq");

declare_program!(pm_amm);

#[program]
pub mod perpathon {
    use super::*;

    /// Creates a league and its vault; the creator pays rent and may fund the
    /// `market_authority` PDA with SOL for spectator markets.
    pub fn create_league(ctx: Context<CreateLeague>, params: CreateLeagueParams) -> Result<()> {
        instructions::create_league::handle_create_league(ctx, params)
    }

    /// Takes one buy-in into the vault and seats the player with starting chips.
    pub fn join_league(ctx: Context<JoinLeague>) -> Result<()> {
        instructions::join_league::handle_join_league(ctx)
    }

    /// Permissionless: goes live with enough players after `start_ts`,
    /// otherwise cancels the league.
    pub fn start_league(ctx: Context<StartLeague>) -> Result<()> {
        instructions::start_league::handle_start_league(ctx)
    }

    /// Fills `size_delta` (signed, base asset e6) of a market at its Pyth mark,
    /// settling realised PnL and the taker fee in cash, if the player stays
    /// within the league's maximum leverage.
    pub fn trade(ctx: Context<Trade>, market_index: u8, size_delta: i64) -> Result<()> {
        instructions::trade::handle_trade(ctx, market_index, size_delta)
    }

    /// Permissionless: eliminates a player whose equity is below the
    /// maintenance margin at the current Pyth marks.
    pub fn liquidate(ctx: Context<Liquidate>, slot: u8) -> Result<()> {
        instructions::liquidate::handle_liquidate(ctx, slot)
    }

    /// Permissionless: once a stage is over, liquidates players below
    /// maintenance margin, cuts the idle and the bottom of the active, and
    /// starts the next stage. The last checkpoint finishes the league.
    pub fn run_checkpoint(ctx: Context<RunCheckpoint>) -> Result<()> {
        instructions::run_checkpoint::handle_run_checkpoint(ctx)
    }

    /// Pays the signer their share of a finished league's pot, or refunds
    /// their buy-in if the league was cancelled. Once per player.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        instructions::claim::handle_claim(ctx)
    }

    /// Pays the creator their fee from a finished league's pot, once.
    pub fn claim_creator_fee(ctx: Context<ClaimCreatorFee>) -> Result<()> {
        instructions::claim_creator_fee::handle_claim_creator_fee(ctx)
    }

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
