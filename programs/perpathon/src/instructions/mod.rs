//! Instruction handlers, one module per instruction. Each module's
//! `handle_*` function is called from the `#[program]` module in `lib.rs`.
//! The glob re-exports are required so Anchor's generated account modules
//! (`__client_accounts_*`) resolve at the crate root.

pub mod create_league;
pub mod join_league;
pub mod liquidate;
pub mod start_league;
pub mod trade;

pub use create_league::*;
pub use join_league::*;
pub use liquidate::*;
pub use start_league::*;
pub use trade::*;
