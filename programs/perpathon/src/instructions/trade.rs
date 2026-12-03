use anchor_lang::prelude::*;
use pyth_solana_receiver_sdk::price_update::PriceUpdateV2;

use crate::{
    constants::{
        BTC_PRICE_FEED, ETH_PRICE_FEED, MIN_TRADE_NOTIONAL_E6, NUM_MARKETS, SOL_PRICE_FEED,
    },
    errors::PerpathonError,
    events::TradeEvent,
    math::{apply_fill, equity, fill_notional, is_liquidatable, margin_ok, notional, taker_fee},
    price::read_marks,
    state::{League, ALIVE, LIVE},
};

#[derive(Accounts)]
pub struct Trade<'info> {
    pub player: Signer<'info>,
    #[account(mut)]
    pub league: AccountLoader<'info, League>,
    /// SOL/USD, BTC/USD and ETH/USD Pyth updates: only the pinned push-oracle
    /// feed accounts. `Account` checks that the Pyth Receiver owns them;
    /// `read_marks` checks feed, age and verification.
    #[account(address = SOL_PRICE_FEED @ PerpathonError::WrongPriceFeed)]
    pub sol_price: Account<'info, PriceUpdateV2>,
    #[account(address = BTC_PRICE_FEED @ PerpathonError::WrongPriceFeed)]
    pub btc_price: Account<'info, PriceUpdateV2>,
    #[account(address = ETH_PRICE_FEED @ PerpathonError::WrongPriceFeed)]
    pub eth_price: Account<'info, PriceUpdateV2>,
}

pub fn handle_trade(ctx: Context<Trade>, market_index: u8, size_delta: i64) -> Result<()> {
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

    let marks = read_marks(
        &ctx.accounts.sol_price,
        &ctx.accounts.btc_price,
        &ctx.accounts.eth_price,
        &clock,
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
