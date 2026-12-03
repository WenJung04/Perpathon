//! Instruction handlers, one module per instruction. Each module's
//! `handle_*` function is called from the `#[program]` module in `lib.rs`.
//! The glob re-exports are required so Anchor's generated account modules
//! (`__client_accounts_*`) resolve at the crate root.

pub mod claim;
pub mod claim_creator_fee;
pub mod create_league;
pub mod create_spectator_market;
pub mod join_league;
pub mod liquidate;
pub mod resolve_spectator_market;
pub mod run_checkpoint;
pub mod start_league;
pub mod sweep_market_authority;
pub mod trade;

pub use claim::*;
pub use claim_creator_fee::*;
pub use create_league::*;
pub use create_spectator_market::*;
pub use join_league::*;
pub use liquidate::*;
pub use resolve_spectator_market::*;
pub use run_checkpoint::*;
pub use start_league::*;
pub use sweep_market_authority::*;
pub use trade::*;
