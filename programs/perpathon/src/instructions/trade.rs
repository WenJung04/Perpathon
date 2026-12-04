use anchor_lang::prelude::*;
use pyth_lazer_solana_contract::cpi::accounts::VerifyMessage;

use crate::{
    constants::{
        MIN_TRADE_NOTIONAL_E6, NUM_MARKETS, PYTH_PRO_PROGRAM_ID, PYTH_PRO_STORAGE,
        PYTH_PRO_TREASURY,
    },
    errors::PerpathonError,
    events::TradeEvent,
    math::{apply_fill, equity, fill_notional, is_liquidatable, margin_ok, notional, taker_fee},
    price::{verify_and_read_marks, PriceWindow},
    state::{League, ALIVE, LIVE},
};

#[derive(Accounts)]
pub struct Trade<'info> {
    /// Pays the Pyth Pro verification fee, hence writable.
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(mut)]
    pub league: AccountLoader<'info, League>,
    /// CHECK: the Pyth Pro verifier program, pinned; `price_message` is
    /// verified by CPI to it (see `price.rs`).
    #[account(address = PYTH_PRO_PROGRAM_ID @ PerpathonError::WrongPriceFeed)]
    pub pyth_pro_program: UncheckedAccount<'info>,
    /// CHECK: the Pro storage (trusted signers), pinned; the Pro program
    /// checks it too.
    #[account(address = PYTH_PRO_STORAGE @ PerpathonError::WrongPriceFeed)]
    pub pyth_pro_storage: UncheckedAccount<'info>,
    /// CHECK: the treasury the storage names, pinned; receives the Pro fee.
    #[account(mut, address = PYTH_PRO_TREASURY @ PerpathonError::WrongPriceFeed)]
    pub pyth_pro_treasury: UncheckedAccount<'info>,
    /// CHECK: the instructions sysvar, by address.
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

impl<'info> Trade<'info> {
    fn verify_message_accounts(&self) -> VerifyMessage<'info> {
        VerifyMessage {
            payer: self.player.to_account_info(),
            storage: self.pyth_pro_storage.to_account_info(),
            treasury: self.pyth_pro_treasury.to_account_info(),
            system_program: self.system_program.to_account_info(),
            instructions_sysvar: self.instructions_sysvar.to_account_info(),
        }
    }
}

pub fn handle_trade(
    ctx: Context<Trade>,
    market_index: u8,
    size_delta: i64,
    price_message: Vec<u8>,
) -> Result<()> {
    let clock = Clock::get()?;
    let mut league = ctx.accounts.league.load_mut()?;
    require!(league.status == LIVE, PerpathonError::NotLive);
    let index = league
        .slot_of(&ctx.accounts.player.key())
        .ok_or(PerpathonError::NotAlive)?;
    require!(
        league.players[index].status == ALIVE,
        PerpathonError::NotAlive
    );
    let market = usize::from(market_index);
    require!(market < NUM_MARKETS, PerpathonError::InvalidParams);
    require!(
        clock.unix_timestamp < league.next_checkpoint_ts(),
        PerpathonError::StageClosed
    );

    let marks = verify_and_read_marks(
        ctx.accounts.verify_message_accounts(),
        price_message,
        &clock,
        PriceWindow::TRADE,
        &mut league.last_price_ts_us,
    )?;
    let player = league.players[index];

    // A player who is already liquidatable has to be liquidated, not trade.
    let pre_equity = equity(player.cash, &player.positions, &marks)?;
    let pre_notional = notional(&player.positions, &marks)?;
    require!(
        !is_liquidatable(pre_equity, pre_notional, league.maint_bps),
        PerpathonError::MarginExceeded
    );

    // Fill at the mark: realised PnL and the taker fee both settle in cash.
    let mark = marks[market];
    let (position, realized) = apply_fill(player.positions[market], size_delta, mark)?;
    let traded = fill_notional(size_delta, mark)?;
    require!(
        traded >= MIN_TRADE_NOTIONAL_E6,
        PerpathonError::TradeTooSmall
    );
    let fee = taker_fee(traded);
    let cash = player
        .cash
        .checked_add(realized)
        .and_then(|cash| cash.checked_sub(fee))
        .ok_or(PerpathonError::MathOverflow)?;
    let mut positions = player.positions;
    positions[market] = position;

    let post_equity = equity(cash, &positions, &marks)?;
    let post_notional = notional(&positions, &marks)?;
    require!(
        margin_ok(
            post_equity,
            post_notional,
            pre_notional,
            league.max_leverage
        ),
        PerpathonError::MarginExceeded
    );

    let traded = u64::try_from(traded).map_err(|_| PerpathonError::MathOverflow)?;
    let stage_notional = player
        .stage_notional
        .checked_add(traded)
        .ok_or(PerpathonError::MathOverflow)?;
    let trade_count = league
        .trade_count
        .checked_add(1)
        .ok_or(PerpathonError::MathOverflow)?;
    let volume_notional = league
        .volume_notional
        .checked_add(traded)
        .ok_or(PerpathonError::MathOverflow)?;
    let slot = &mut league.players[index];
    slot.cash = cash;
    slot.positions = positions;
    slot.stage_notional = stage_notional;
    league.trade_count = trade_count;
    league.volume_notional = volume_notional;

    emit!(TradeEvent {
        league: ctx.accounts.league.key(),
        player: ctx.accounts.player.key(),
        market: market_index,
        size_delta,
        price: mark,
        fee,
    });
    Ok(())
}
