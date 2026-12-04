mod common;

use {
    anchor_lang::{prelude::Pubkey, solana_program::instruction::error::InstructionError},
    common::*,
    perpathon::{
        constants::{
            MARKET_BTC, MARKET_ETH, MARKET_SOL, PRO_FEED_IDS, PYTH_PRO_PROGRAM_ID,
            PYTH_PRO_STORAGE, PYTH_PRO_TREASURY,
        },
        errors::PerpathonError,
        events::{LiquidationEvent, TradeEvent},
        state::{PlayerSlot, ALIVE, LIQUIDATED},
    },
    solana_keypair::Keypair,
    solana_signer::Signer,
};

const START_CHIPS: i64 = 10_000_000_000;
const ONE_HOUR: i64 = 3_600;
/// `default_params`: a stage lasts 600 s.
const STAGE_SECS: i64 = 600;

/// A live league (default params) with two players, alice in slot 0 and bob in
/// slot 1, and the clock at `start_ts` with fresh default prices.
fn live_league() -> (TestEnv, Pubkey, Keypair, Keypair) {
    let (mut env, league, alice, bob, start_ts) = registered_league();
    env.warp_to(start_ts);
    env.start_league(league);
    env.set_default_prices();
    (env, league, alice, bob)
}

/// A registration-phase league with two joined players, and its `start_ts`.
fn registered_league() -> (TestEnv, Pubkey, Keypair, Keypair, i64) {
    let mut env = TestEnv::new();
    let start_ts = env.now() + ONE_HOUR;
    let league = env.create_league(env.default_params(start_ts));
    let alice = env.new_funded_player(100_000_000);
    let bob = env.new_funded_player(100_000_000);
    env.join(&alice, league);
    env.join(&bob, league);
    (env, league, alice, bob, start_ts)
}

fn slot_of(env: &TestEnv, league: Pubkey, index: usize) -> PlayerSlot {
    env.league(league).players[index]
}

/// Publishes SOL at `price_e6` as of now.
fn set_sol_now(env: &mut TestEnv, price_e6: i64) {
    let now = env.now();
    env.set_price(MARKET_SOL, price_e6, now);
}

#[test]
fn long_sol_then_close_in_profit() {
    let (mut env, league, alice, _bob) = live_league();

    set_sol_now(&mut env, 100_000_000);
    let opened = env.trade(&alice, league, MARKET_SOL, 2_000_000);
    let open = slot_of(&env, league, 0);
    assert_eq!(open.positions[0].size, 2_000_000);
    assert_eq!(open.positions[0].entry, 100_000_000);
    // Opening realises nothing; only the fee on 200 chips of notional is paid.
    assert_eq!(open.cash, START_CHIPS - 100_000);
    let fill = |size_delta, price, fee| TradeEvent {
        league,
        player: alice.pubkey(),
        market: MARKET_SOL,
        size_delta,
        price,
        fee,
    };
    assert_eq!(
        emitted::<TradeEvent>(&opened),
        [fill(2_000_000, 100_000_000, 100_000)]
    );

    set_sol_now(&mut env, 110_000_000);
    let closed = env.trade(&alice, league, MARKET_SOL, -2_000_000);
    assert_eq!(
        emitted::<TradeEvent>(&closed),
        [fill(-2_000_000, 110_000_000, 110_000)]
    );

    // +20 chips of PnL, minus the fees on 200 and 220 chips of notional.
    let state = env.league(league);
    let slot = state.players[0];
    assert_eq!(slot.cash, 10_000_000_000 + 20_000_000 - 100_000 - 110_000);
    assert_eq!(slot.positions[0].size, 0);
    assert_eq!(slot.positions[0].entry, 0);
    // Both fills count towards the stage's traded notional.
    assert_eq!(slot.stage_notional, 200_000_000 + 220_000_000);
    assert_eq!(slot.status, ALIVE);
    assert_eq!(state.trade_count, 2);
    assert_eq!(state.volume_notional, 200_000_000 + 220_000_000);
    // Bob never traded.
    assert_eq!(state.players[1].stage_notional, 0);
    assert_eq!(state.players[1].cash, START_CHIPS);
}

/// A trade must fill at least 100 chips of notional. Smaller ones pay no fee
/// (5 bps floors to nothing on dust) and would only pad the counters.
#[test]
fn trades_below_100_chips_rejected() {
    let (mut env, league, alice, _bob) = live_league();

    // SOL at 100: one unit (a fee of 0), and 0.999999 SOL (99.9999 chips),
    // in either direction. BTC at 100_000: 0.000999 BTC (99.9 chips).
    for (market, size) in [
        (MARKET_SOL, 1),
        (MARKET_SOL, -1),
        (MARKET_SOL, 999_999),
        (MARKET_SOL, -999_999),
        (MARKET_BTC, 999),
    ] {
        assert_anchor_err(
            env.try_trade(&alice, league, market, size),
            PerpathonError::TradeTooSmall,
        );
    }
    let state = env.league(league);
    assert_eq!(state.trade_count, 0);
    assert_eq!(state.volume_notional, 0);
    assert_eq!(state.players[0].cash, START_CHIPS);
    assert_eq!(state.players[0].stage_notional, 0);

    // Exactly 100 chips is enough: 1 SOL, 0.001 BTC.
    env.trade(&alice, league, MARKET_SOL, 1_000_000);
    env.trade(&alice, league, MARKET_BTC, -1_000);
    let state = env.league(league);
    assert_eq!(state.trade_count, 2);
    assert_eq!(state.players[0].stage_notional, 200_000_000);
}

#[test]
fn over_20x_rejected() {
    let (mut env, league, alice, _bob) = live_league();
    assert_anchor_err(
        env.try_trade(&alice, league, MARKET_SOL, 2_000_000_001),
        PerpathonError::MarginExceeded,
    );
    // A rejected trade leaves no trace.
    let state = env.league(league);
    assert_eq!(state.trade_count, 0);
    assert_eq!(state.players[0].cash, START_CHIPS);
    assert_eq!(state.players[0].stage_notional, 0);
}

#[test]
fn stale_price_rejected() {
    let (mut env, league, alice, _bob) = live_league();
    let now = env.now();

    env.set_price(MARKET_SOL, 100_000_000, now - 61);
    assert_anchor_err(
        env.try_trade(&alice, league, MARKET_SOL, 1_000_000),
        PerpathonError::StalePrice,
    );

    // A trade price may be 10 s old (`TRADE_MAX_AGE_US`): one microsecond
    // more is stale, exactly 10 s is still acceptable.
    env.set_price_timestamp_us(now * 1_000_000 - 10_000_001);
    assert_anchor_err(
        env.try_trade(&alice, league, MARKET_SOL, 1_000_000),
        PerpathonError::StalePrice,
    );
    assert_eq!(env.league(league).trade_count, 0);
    env.set_price_timestamp_us(now * 1_000_000 - 10_000_000);
    env.trade(&alice, league, MARKET_SOL, 1_000_000);
}

/// Markets are found by Pro feed ID (SOL 6, BTC 1, ETH 2), wherever the feed
/// sits in the message; a message that lacks one of them, carries another
/// feed in its place, or lists one twice marks nothing.
#[test]
fn wrong_feed_rejected() {
    let (mut env, league, alice, _bob) = live_league();
    let now_us = env.now() * 1_000_000;
    let signed = |env: &TestEnv, feeds| {
        sign_pro_message(&env.price_signer, &pro_payload_with_feeds(feeds, now_us))
    };
    let [sol, btc, eth] = PRO_FEED_IDS;

    // An unrelated feed (7) where ETH's should be.
    let message = signed(
        &env,
        vec![
            pro_feed(sol, 100_000_000),
            pro_feed(btc, 100_000_000_000),
            pro_feed(7, 4_000_000_000),
        ],
    );
    assert_anchor_err(
        env.try_trade_with_message(&alice, league, MARKET_SOL, 1_000_000, message),
        PerpathonError::WrongPriceFeed,
    );

    // No SOL feed at all.
    let message = signed(
        &env,
        vec![pro_feed(btc, 100_000_000_000), pro_feed(eth, 4_000_000_000)],
    );
    assert_anchor_err(
        env.try_trade_with_message(&alice, league, MARKET_SOL, 1_000_000, message),
        PerpathonError::WrongPriceFeed,
    );

    // The BTC feed in SOL's place: BTC twice, SOL missing.
    let message = signed(
        &env,
        vec![
            pro_feed(btc, 100_000_000),
            pro_feed(btc, 100_000_000_000),
            pro_feed(eth, 4_000_000_000),
        ],
    );
    assert_anchor_err(
        env.try_trade_with_message(&alice, league, MARKET_SOL, 1_000_000, message),
        PerpathonError::WrongPriceFeed,
    );
    assert_eq!(env.league(league).trade_count, 0);

    // The right feeds in another order mark each market by its ID: SOL at
    // 100, not BTC's 100_000.
    let message = signed(
        &env,
        vec![
            pro_feed(eth, 4_000_000_000),
            pro_feed(btc, 100_000_000_000),
            pro_feed(sol, 100_000_000),
        ],
    );
    let filled = env
        .try_trade_with_message(&alice, league, MARKET_SOL, 1_000_000, message)
        .unwrap();
    assert_eq!(emitted::<TradeEvent>(&filled)[0].price, 100_000_000);
}

/// Prices come only from Pyth Pro messages that the pinned Pro program
/// verifies, so a caller can choose only among genuine recent ones (R33):
/// - a trade, among messages up to 10 s old and up to 10 s behind the newest
///   price the league has used (wallet approval takes time);
/// - a liquidation or a checkpoint, among messages at most 5 s old and never
///   behind that newest price;
/// - a checkpoint, moreover, only among messages from its deadline on.
///
/// A forged price source, an old message, one behind the league or one from
/// before the deadline marks nothing.
#[test]
fn a_caller_picks_prices_only_within_narrow_windows() {
    let (mut env, league, alice, _bob) = live_league();
    let now = env.now();

    // Another Pro program, storage or treasury in place of the pinned one is
    // refused, e.g. a storage of the same layout that trusts a forger's key.
    let forger = Keypair::new();
    let forged_storage = Pubkey::new_unique();
    env.svm
        .set_account(
            forged_storage,
            pro_storage_trusting(&[(forger.pubkey(), TEST_SIGNER_EXPIRES_AT)]),
        )
        .unwrap();
    for (position, pinned) in [
        (2, PYTH_PRO_PROGRAM_ID),
        (3, PYTH_PRO_STORAGE),
        (4, PYTH_PRO_TREASURY),
    ] {
        let message = sign_pro_message(&forger, &pro_payload(&env.quote));
        let mut ix = trade_ix(
            &alice.pubkey(),
            league,
            MARKET_SOL,
            1_000_000,
            message.clone(),
        );
        assert_eq!(ix.accounts[position].pubkey, pinned);
        ix.accounts[position].pubkey = if pinned == PYTH_PRO_STORAGE {
            forged_storage
        } else {
            Pubkey::new_unique()
        };
        assert_anchor_err(
            env.send(&TestEnv::priced_ixs(vec![], ix, &message), &[&alice]),
            PerpathonError::WrongPriceFeed,
        );
    }
    assert_eq!(env.league(league).trade_count, 0);

    // Alice is 19x long at 100: healthy at the current price. A genuine
    // message from 30 s ago still shows SOL at 95.5, where she would be
    // liquidatable; a rival cannot liquidate her with it.
    set_sol_now(&mut env, 100_000_000);
    env.trade(&alice, league, MARKET_SOL, 1_900_000_000);
    env.set_price(MARKET_SOL, 95_500_000, now - 30);
    let thirty_s_old = env.price_message();
    assert_anchor_err(
        env.try_liquidate_with_message(league, 0, thirty_s_old),
        PerpathonError::StalePrice,
    );
    // Nor with one 3 s old: fresh enough for a liquidation, but behind the
    // price her trade used.
    env.set_price_timestamp_us(now * 1_000_000 - 3_000_000);
    let three_s_old = env.price_message();
    assert_anchor_err(
        env.try_liquidate_with_message(league, 0, three_s_old),
        PerpathonError::StalePrice,
    );
    set_sol_now(&mut env, 100_000_000);
    assert_anchor_err(
        env.try_liquidate(league, 0),
        PerpathonError::NotLiquidatable,
    );
    assert_eq!(slot_of(&env, league, 0).status, ALIVE);

    // A due checkpoint cannot be marked at a price from before its deadline,
    // even a fresh one: a message from 1 s before the deadline, showing SOL at
    // 95.5, would liquidate her in the checkpoint's margin sweep.
    let due = env.league(league).next_checkpoint_ts();
    env.warp_to(due + 1);
    env.set_default_prices();
    env.set_price(MARKET_SOL, 95_500_000, due - 1);
    let before_deadline = env.price_message();
    let before = env.svm.get_account(&league).unwrap().data;
    assert_anchor_err(
        env.try_run_checkpoint_with(league, vec![], before_deadline),
        PerpathonError::StalePrice,
    );
    assert!(env.svm.get_account(&league).unwrap().data == before);
    env.set_default_prices();
    env.run_checkpoint(league);
    let state = env.league(league);
    assert_eq!(state.checkpoints_done, 1);
    assert_eq!(state.players[0].status, ALIVE);
}

/// A message whose signature does not verify, or that a key the Pro storage
/// does not trust signed, never marks anything.
#[test]
fn unverified_or_untrusted_price_rejected() {
    let (mut env, league, alice, _bob) = live_league();

    // Signed, then SOL's price raised by one unit in the payload: the ed25519
    // program (instruction 0) refuses the signature.
    let tampered = with_sol_price_bumped(&env.price_message());
    assert_signature_rejected(
        env.try_trade_with_message(&alice, league, MARKET_SOL, 1_000_000, tampered),
        0,
    );

    // A well-formed message, signed by a key that is not a trusted signer.
    let stranger = Keypair::new();
    let untrusted = sign_pro_message(&stranger, &pro_payload(&env.quote));
    assert_pro_rejected(
        env.try_trade_with_message(&alice, league, MARKET_SOL, 1_000_000, untrusted),
        InstructionError::MissingRequiredSignature,
        "NotTrustedSigner",
    );
    assert_eq!(env.league(league).trade_count, 0);
}

#[test]
fn nonpositive_price_rejected() {
    let (mut env, league, alice, _bob) = live_league();
    let now = env.now();

    // Zero and negative, on the traded market and on markets that are only
    // marks: every feed is read, so every feed is checked.
    for (market, price_e6) in [
        (MARKET_SOL, 0),
        (MARKET_SOL, -1),
        (MARKET_BTC, 0),
        (MARKET_ETH, -5_000_000),
    ] {
        env.set_default_prices();
        env.set_price(market, price_e6, now);
        assert_anchor_err(
            env.try_trade(&alice, league, MARKET_SOL, 1_000_000),
            PerpathonError::InvalidPrice,
        );
    }
}

#[test]
fn trade_before_start_rejected() {
    let (mut env, league, alice, _bob, _start_ts) = registered_league();
    assert_anchor_err(
        env.try_trade(&alice, league, MARKET_SOL, 1_000_000),
        PerpathonError::NotLive,
    );
}

#[test]
fn trade_input_checks() {
    let (mut env, league, alice, _bob) = live_league();

    assert_anchor_err(
        env.try_trade(&alice, league, MARKET_SOL, 0),
        PerpathonError::ZeroSize,
    );
    assert_anchor_err(
        env.try_trade(&alice, league, 3, 1_000_000),
        PerpathonError::InvalidParams,
    );
    // Only seated players trade.
    let stranger = env.new_funded_player(0);
    assert_anchor_err(
        env.try_trade(&stranger, league, MARKET_SOL, 1_000_000),
        PerpathonError::NotAlive,
    );
}

#[test]
fn trading_stops_when_the_stage_closes() {
    let (mut env, league, alice, _bob) = live_league();
    let start_ts = env.league(league).start_ts;

    // The last second of the stage still trades; the boundary does not.
    env.warp_to(start_ts + STAGE_SECS - 1);
    env.set_default_prices();
    env.trade(&alice, league, MARKET_SOL, 1_000_000);

    env.warp_to(start_ts + STAGE_SECS);
    env.set_default_prices();
    assert_anchor_err(
        env.try_trade(&alice, league, MARKET_SOL, 1_000_000),
        PerpathonError::StageClosed,
    );
}

#[test]
fn liquidate_underwater_player() {
    let (mut env, league, alice, bob) = live_league();

    // 19x after the fee: equity 9_905 chips on 190_000 notional passes 20x.
    set_sol_now(&mut env, 100_000_000);
    env.trade(&alice, league, MARKET_SOL, 1_900_000_000);
    assert_eq!(slot_of(&env, league, 0).cash, START_CHIPS - 95_000_000);

    // SOL at 95.5: equity 1_355 chips < 5% of 181_450 chips of notional.
    set_sol_now(&mut env, 95_500_000);
    let liquidated = env.liquidate(league, 0);
    assert_eq!(
        emitted::<LiquidationEvent>(&liquidated),
        [LiquidationEvent {
            league,
            player: alice.pubkey(),
            slot: 0,
            equity: 1_355_000_000,
        }]
    );

    let state = env.league(league);
    let slot = state.players[0];
    assert_eq!(slot.owner, alice.pubkey());
    assert_eq!(slot.status, LIQUIDATED);
    assert_eq!(slot.out_at_checkpoint, state.checkpoints_done);
    assert_eq!(slot.cash, 0);
    assert!(slot.positions.iter().all(|p| p.size == 0 && p.entry == 0));
    // Bob is untouched.
    assert_eq!(state.players[1].owner, bob.pubkey());
    assert_eq!(state.players[1].status, ALIVE);
    assert_eq!(state.players[1].cash, START_CHIPS);

    // Already out.
    assert_anchor_err(env.try_liquidate(league, 0), PerpathonError::NotAlive);

    // And no longer able to trade.
    assert_anchor_err(
        env.try_trade(&alice, league, MARKET_SOL, 1_000_000),
        PerpathonError::NotAlive,
    );
}

#[test]
fn liquidate_healthy_player_fails() {
    let (mut env, league, alice, _bob) = live_league();

    // Flat: nothing to liquidate.
    assert_anchor_err(
        env.try_liquidate(league, 0),
        PerpathonError::NotLiquidatable,
    );

    // Leveraged but well above maintenance margin.
    env.trade(&alice, league, MARKET_SOL, 1_000_000_000);
    assert_anchor_err(
        env.try_liquidate(league, 0),
        PerpathonError::NotLiquidatable,
    );
    assert_eq!(slot_of(&env, league, 0).status, ALIVE);
}

#[test]
fn liquidate_slot_checks() {
    let (mut env, league, _alice, _bob) = live_league();

    // An empty slot and an out-of-range slot are not alive players.
    assert_anchor_err(env.try_liquidate(league, 2), PerpathonError::NotAlive);
    assert_anchor_err(env.try_liquidate(league, 48), PerpathonError::NotAlive);
    assert_anchor_err(env.try_liquidate(league, u8::MAX), PerpathonError::NotAlive);

    // Before the league is live there is nothing to liquidate.
    let (mut env, league, _alice, _bob, _start_ts) = registered_league();
    assert_anchor_err(env.try_liquidate(league, 0), PerpathonError::NotLive);
}

#[test]
fn underwater_player_cannot_trade_but_can_be_liquidated_after_the_stage() {
    let (mut env, league, alice, _bob) = live_league();
    set_sol_now(&mut env, 100_000_000);
    env.trade(&alice, league, MARKET_SOL, 1_900_000_000);

    set_sol_now(&mut env, 95_500_000);
    // Underwater, even closing the position is refused: liquidation owns it.
    assert_anchor_err(
        env.try_trade(&alice, league, MARKET_SOL, -1_900_000_000),
        PerpathonError::MarginExceeded,
    );

    // Past the stage end (checkpoint not yet run) liquidation still works.
    let next_checkpoint = env.league(league).next_checkpoint_ts();
    env.warp_to(next_checkpoint + 1);
    env.set_default_prices();
    set_sol_now(&mut env, 95_500_000);
    env.liquidate(league, 0);
    assert_eq!(slot_of(&env, league, 0).status, LIQUIDATED);
}
