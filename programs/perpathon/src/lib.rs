use anchor_lang::prelude::*;

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod math;
pub mod price;
pub mod state;
pub mod vault;

pub use instructions::*;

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
    /// settling realised PnL and the taker fee in cash, if the fill is at
    /// least `MIN_TRADE_NOTIONAL_E6` of notional and the player stays within
    /// the league's maximum leverage. The fill counts towards the player's
    /// traded notional for the stage.
    ///
    /// `price_message` is a Pyth Pro update (`solana` format) for SOL, BTC
    /// and ETH. The instruction just before this one must be the ed25519
    /// program's verification of it, in place in this instruction's data
    /// (see `price.rs`). The player pays the Pro fee. The price may be up to
    /// 10 s old and up to 10 s behind the newest price the league has used.
    pub fn trade(
        ctx: Context<Trade>,
        market_index: u8,
        size_delta: i64,
        price_message: Vec<u8>,
    ) -> Result<()> {
        instructions::trade::handle_trade(ctx, market_index, size_delta, price_message)
    }

    /// Permissionless: eliminates a player whose equity is below the
    /// maintenance margin at the current Pyth marks. `price_message` as in
    /// `trade`; the cranker pays the Pro fee. The price must be at most 5 s
    /// old and not behind the newest price the league has used.
    pub fn liquidate(ctx: Context<Liquidate>, slot: u8, price_message: Vec<u8>) -> Result<()> {
        instructions::liquidate::handle_liquidate(ctx, slot, price_message)
    }

    /// Permissionless: once a stage is over, liquidates players below
    /// maintenance margin, cuts the idle and the bottom of the active, and
    /// starts the next stage. The last checkpoint finishes the league.
    /// `price_message` as in `trade`; the cranker pays the Pro fee. The price
    /// must be at most 5 s old, not behind the newest price the league has
    /// used, and from the checkpoint's deadline on.
    pub fn run_checkpoint(ctx: Context<RunCheckpoint>, price_message: Vec<u8>) -> Result<()> {
        instructions::run_checkpoint::handle_run_checkpoint(ctx, price_message)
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

    /// Creator only, in registration or live: creates the pm-AMM market "will
    /// the player in `slot` survive to the finish?" for a featured slot
    /// (`slot < MAX_FEATURED`) whose player is still alive, by CPI signed by
    /// the `market_authority` PDA,
    /// which pays the rent. It closes at the league's expected end.
    pub fn create_spectator_market(
        ctx: Context<CreateSpectatorMarket>,
        slot: u8,
        market_id: u64,
        initial_price_bps: u16,
    ) -> Result<()> {
        instructions::create_spectator_market::handle_create_spectator_market(
            ctx,
            slot,
            market_id,
            initial_price_bps,
        )
    }

    /// Permissionless: settles the spectator market of `slot` from league
    /// state, YES if the player survived a FINISHED league, otherwise NO (a
    /// CANCELLED league settles NO).
    pub fn resolve_spectator_market(ctx: Context<ResolveSpectatorMarket>, slot: u8) -> Result<()> {
        instructions::resolve_spectator_market::handle_resolve_spectator_market(ctx, slot)
    }

    /// Creator only: pays the creator what the `market_authority` PDA holds.
    /// The whole balance of `source` (the PDA's token account that collects
    /// the pm-AMM creator fees) moves in any status; all of the PDA's SOL
    /// moves only once the league is FINISHED or CANCELLED (before that it
    /// pays for spectator markets, and stays). Settling markets needs no SOL.
    pub fn sweep_market_authority(ctx: Context<SweepMarketAuthority>) -> Result<()> {
        instructions::sweep_market_authority::handle_sweep_market_authority(ctx)
    }
}
