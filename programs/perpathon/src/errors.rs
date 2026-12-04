use anchor_lang::prelude::*;

#[error_code]
pub enum PerpathonError {
    #[msg("Oracle price is older than the maximum allowed age")]
    StalePrice,
    #[msg("Price account does not match the expected feed")]
    WrongPriceFeed,
    #[msg("Wallet has already joined this league")]
    AlreadyJoined,
    #[msg("League is full")]
    LeagueFull,
    #[msg("Registration is closed")]
    RegistrationClosed,
    #[msg("League is not live")]
    NotLive,
    #[msg("The current stage is closed for trading")]
    StageClosed,
    #[msg("Checkpoint is not due yet")]
    CheckpointNotDue,
    #[msg("Player is not alive")]
    NotAlive,
    #[msg("Player is not liquidatable")]
    NotLiquidatable,
    #[msg("Trade exceeds the maximum leverage")]
    MarginExceeded,
    #[msg("Trade size must be non-zero")]
    ZeroSize,
    #[msg("Payout already claimed")]
    AlreadyClaimed,
    #[msg("Nothing to claim")]
    NothingToClaim,
    #[msg("Invalid league parameters")]
    InvalidParams,
    #[msg("League is not finished")]
    NotFinished,
    #[msg("Player is not featured")]
    NotFeatured,
    #[msg("Spectator market already exists")]
    MarketExists,
    #[msg("Arithmetic overflow")]
    MathOverflow,
    #[msg("Unauthorized")]
    Unauthorized,
    #[msg("League has not reached its start time")]
    TooEarly,
    #[msg("League has already started")]
    AlreadyStarted,
    #[msg("Oracle price is not positive")]
    InvalidPrice,
    #[msg("Market is not this player's spectator market")]
    WrongMarket,
    #[msg("Trade notional is below the minimum")]
    TradeTooSmall,
    #[msg("Price message is malformed or has no ed25519 verify instruction before it")]
    InvalidPriceMessage,
}
