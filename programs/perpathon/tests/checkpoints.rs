//! Checkpoints, finishing, payouts and refunds: `run_checkpoint`, `claim` and
//! `claim_creator_fee`.
//!
//! Money in the default league: 4 players pay 10 mUSDC each, so the pot is
//! 40_000_000 base units, the 5% creator fee is 2_000_000 and the survivors
//! share the remaining 38_000_000.

mod common;

use {
    anchor_lang::{error::ErrorCode, prelude::Pubkey},
    common::*,
    perpathon::{
        constants::{ACTIVE_STAGE_NOTIONAL_E6, MARKET_BTC, MARKET_ETH, MARKET_SOL},
        errors::PerpathonError,
        events::{CheckpointEvent, ClaimEvent},
        state::{ALIVE, CANCELLED, CUT, FINISHED, LIQUIDATED, LIVE, SURVIVOR},
    },
    solana_keypair::Keypair,
    solana_signer::Signer,
};

const BUY_IN: u64 = 10_000_000;
/// Every player's starting chips, e6.
const START_CHIPS: i64 = 10_000_000_000;
/// `DEFAULT_PRICES_USD` of BTC and ETH, e6.
const BTC_E6: i64 = 100_000_000_000;
const ETH_E6: i64 = 4_000_000_000;
/// mUSDC each test player starts with.
const FUNDS: u64 = 100_000_000;
const ONE_HOUR: i64 = 3_600;
/// `default_params`: a stage lasts 600 s.
const STAGE_SECS: i64 = 600;
/// 5% of the 40_000_000 pot.
const CREATOR_FEE: u64 = 2_000_000;
/// The pot net of the creator fee.
const DISTRIBUTABLE: u128 = 38_000_000;
/// One SOL of position size (base asset e6).
const ONE_SOL: i64 = 1_000_000;
/// A 19x long on SOL at 100: underwater once SOL falls to 95.5.
const NINETEEN_X_SOL: i64 = 1_900_000_000;
const SOL_CRASH_E6: i64 = 95_500_000;

/// A live league with `players` joined players (slot i = `players[i]`) and
/// `num_checkpoints` checkpoints; the clock is at `start_ts` with fresh default
/// prices.
fn live_league(players: usize, num_checkpoints: u8) -> (TestEnv, Pubkey, Vec<Keypair>) {
    let mut env = TestEnv::new();
    let start_ts = env.now() + ONE_HOUR;
    let mut params = env.default_params(start_ts);
    params.num_checkpoints = num_checkpoints;
    let league = env.create_league(params);
    let wallets: Vec<Keypair> = (0..players).map(|_| env.new_funded_player(FUNDS)).collect();
    for wallet in &wallets {
        env.join(wallet, league);
    }
    env.warp_to(start_ts);
    env.start_league(league);
    env.set_default_prices();
    (env, league, wallets)
}

/// Publishes SOL at `price_e6` as of now.
fn set_sol_now(env: &mut TestEnv, price_e6: i64) {
    let now = env.now();
    env.set_price(MARKET_SOL, price_e6, now);
}

/// Warps to the moment the next checkpoint is due, with fresh default prices
/// except SOL, which is published at `sol_e6`.
fn advance_to_checkpoint(env: &mut TestEnv, league: Pubkey, sol_e6: i64) {
    let due = env.league(league).next_checkpoint_ts();
    env.warp_to(due);
    env.set_default_prices();
    set_sol_now(env, sol_e6);
}

/// What a survivor with `final_equity` is owed, computed independently of the
/// program's `payout` (floor of the pro-rata share of the distributable pot).
fn expected_payout(final_equity: i64, total_final_equity: u64) -> u64 {
    let share =
        DISTRIBUTABLE * u128::try_from(final_equity).unwrap() / u128::from(total_final_equity);
    u64::try_from(share).unwrap()
}

/// 4 players, 2 checkpoints, a full run to FINISHED. Every trade is at least
/// 10,000 chips of notional, so every trader is active. Equities are ordered
/// by construction:
/// - stage 1 (SOL 100 to 110): p0 long 200 SOL, p1 long 100, p2 short 100, p3
///   short 200, so the bottom quarter (p3) is cut at checkpoint 1;
/// - stage 2 (SOL 110 to 107): p0 and p1 each add 100 SOL long, p2 adds 100
///   SOL short, so p2 is cut at checkpoint 2.
///
/// p0 and p1 survive with distinct final equities.
fn finished_league() -> (TestEnv, Pubkey, Vec<Keypair>) {
    let (mut env, league, players) = live_league(4, 2);

    set_sol_now(&mut env, 100_000_000);
    env.trade(&players[0], league, MARKET_SOL, 200 * ONE_SOL);
    env.trade(&players[1], league, MARKET_SOL, 100 * ONE_SOL);
    env.trade(&players[2], league, MARKET_SOL, -100 * ONE_SOL);
    env.trade(&players[3], league, MARKET_SOL, -200 * ONE_SOL);
    advance_to_checkpoint(&mut env, league, 110_000_000);
    env.run_checkpoint(league);

    set_sol_now(&mut env, 110_000_000);
    env.trade(&players[0], league, MARKET_SOL, 100 * ONE_SOL);
    env.trade(&players[1], league, MARKET_SOL, 100 * ONE_SOL);
    env.trade(&players[2], league, MARKET_SOL, -100 * ONE_SOL);
    advance_to_checkpoint(&mut env, league, 107_000_000);
    env.run_checkpoint(league);

    (env, league, players)
}

#[test]
fn checkpoint_not_due_then_due() {
    let (mut env, league, _players) = live_league(4, 2);
    let start_ts = env.league(league).start_ts;

    env.warp_to(start_ts + STAGE_SECS - 1);
    env.set_default_prices();
    assert_anchor_err(
        env.try_run_checkpoint(league),
        PerpathonError::CheckpointNotDue,
    );
    assert_eq!(env.league(league).checkpoints_done, 0);

    env.warp_to(start_ts + STAGE_SECS);
    env.set_default_prices();
    env.run_checkpoint(league);
    let state = env.league(league);
    assert_eq!(state.checkpoints_done, 1);
    assert_eq!(state.status, LIVE);
    // The next stage began with this crank.
    assert_eq!(state.stage_start_ts, start_ts + STAGE_SECS);
    assert_eq!(state.next_checkpoint_ts(), start_ts + 2 * STAGE_SECS);

    // Nobody traded, so only the best equity survives; all tied, so the
    // earliest joiner does. The others leave flat with their 10,000 chips.
    assert_eq!(state.players[0].status, ALIVE);
    for slot in &state.players[1..4] {
        assert_eq!(slot.status, CUT);
        assert_eq!(slot.out_at_checkpoint, 0);
        assert_eq!(slot.final_equity, START_CHIPS);
        assert_eq!(slot.cash, START_CHIPS);
    }

    // The next stage has just begun: its checkpoint is not due.
    assert_anchor_err(
        env.try_run_checkpoint(league),
        PerpathonError::CheckpointNotDue,
    );
}

#[test]
fn late_crank_gives_next_stage_full_interval() {
    let (mut env, league, players) = live_league(4, 2);
    let start_ts = env.league(league).start_ts;
    assert_eq!(env.league(league).stage_start_ts, start_ts);

    // Stage 1: everyone trades, ordered by direction and size (as in
    // `finished_league`), so the bottom quarter is p3.
    set_sol_now(&mut env, 100_000_000);
    env.trade(&players[0], league, MARKET_SOL, 200 * ONE_SOL);
    env.trade(&players[1], league, MARKET_SOL, 100 * ONE_SOL);
    env.trade(&players[2], league, MARKET_SOL, -100 * ONE_SOL);
    env.trade(&players[3], league, MARKET_SOL, -200 * ONE_SOL);

    // The keeper is 900 s late, more than a whole interval.
    let late_crank = start_ts + STAGE_SECS + 900;
    env.warp_to(late_crank);
    env.set_default_prices();
    set_sol_now(&mut env, 110_000_000);
    env.run_checkpoint(league);

    let state = env.league(league);
    assert_eq!(state.checkpoints_done, 1);
    assert_eq!(state.players[3].status, CUT);
    assert_eq!(state.stage_start_ts, late_crank);
    assert_eq!(state.next_checkpoint_ts(), late_crank + STAGE_SECS);
    // One stage is left, a full interval long.
    assert_eq!(state.end_ts(), late_crank + STAGE_SECS);

    // The new stage is not due early (the old schedule's second checkpoint
    // fell in the past) ...
    env.warp_to(late_crank + STAGE_SECS - 1);
    env.set_default_prices();
    set_sol_now(&mut env, 110_000_000);
    assert_anchor_err(
        env.try_run_checkpoint(league),
        PerpathonError::CheckpointNotDue,
    );
    // ... and trading is open for its whole length.
    env.trade(&players[0], league, MARKET_SOL, 100 * ONE_SOL);
    env.trade(&players[1], league, MARKET_SOL, 100 * ONE_SOL);
    env.trade(&players[2], league, MARKET_SOL, -100 * ONE_SOL);

    env.warp_to(late_crank + STAGE_SECS);
    env.set_default_prices();
    set_sol_now(&mut env, 107_000_000);
    let done = env.run_checkpoint(league);
    assert_eq!(
        emitted::<CheckpointEvent>(&done),
        [CheckpointEvent {
            league,
            index: 1,
            marks: [107_000_000, BTC_E6, ETH_E6],
            cut: vec![2],
            liquidated: vec![],
            finished: true,
        }]
    );

    // Nobody who traded was idle-cut: only the weakest of the three active
    // players (p2) is out, and the other two share the pot.
    let state = env.league(league);
    assert_eq!(state.status, FINISHED);
    assert_eq!(state.players[2].status, CUT);
    assert_eq!(state.players[2].out_at_checkpoint, 1);
    assert_eq!(state.players[0].status, SURVIVOR);
    assert_eq!(state.players[1].status, SURVIVOR);
    assert!(state.players[0].final_equity > state.players[1].final_equity);
    assert!(state.players[1].final_equity > 0);
}

#[test]
fn late_start_shifts_first_checkpoint() {
    let mut env = TestEnv::new();
    let start_ts = env.now() + ONE_HOUR;
    let mut params = env.default_params(start_ts);
    params.num_checkpoints = 2;
    let league = env.create_league(params);
    let players: Vec<Keypair> = (0..4).map(|_| env.new_funded_player(FUNDS)).collect();
    for player in &players {
        env.join(player, league);
    }

    // Nobody starts the league until 300 s after `start_ts`.
    let late_start = start_ts + 300;
    env.warp_to(late_start);
    env.start_league(league);
    env.set_default_prices();
    let state = env.league(league);
    assert_eq!(state.status, LIVE);
    assert_eq!(state.stage_start_ts, late_start);
    assert_eq!(state.next_checkpoint_ts(), late_start + STAGE_SECS);
    assert_eq!(state.end_ts(), late_start + 2 * STAGE_SECS);

    // The nominal first checkpoint time passes: the stage is still open.
    env.warp_to(start_ts + STAGE_SECS);
    env.set_default_prices();
    assert_anchor_err(
        env.try_run_checkpoint(league),
        PerpathonError::CheckpointNotDue,
    );
    env.trade(&players[0], league, MARKET_SOL, ONE_SOL);

    env.warp_to(late_start + STAGE_SECS - 1);
    env.set_default_prices();
    assert_anchor_err(
        env.try_run_checkpoint(league),
        PerpathonError::CheckpointNotDue,
    );
    env.warp_to(late_start + STAGE_SECS);
    env.set_default_prices();
    env.run_checkpoint(league);
    let state = env.league(league);
    assert_eq!(state.checkpoints_done, 1);
    assert_eq!(state.stage_start_ts, late_start + STAGE_SECS);
}

#[test]
fn run_checkpoint_requires_a_live_league() {
    // Registration.
    let mut env = TestEnv::new();
    let start_ts = env.now() + ONE_HOUR;
    let league = env.create_league(env.default_params(start_ts));
    env.warp_to(start_ts + STAGE_SECS);
    env.set_default_prices();
    assert_anchor_err(env.try_run_checkpoint(league), PerpathonError::NotLive);

    // Cancelled (started with no players).
    env.start_league(league);
    assert_eq!(env.league(league).status, CANCELLED);
    assert_anchor_err(env.try_run_checkpoint(league), PerpathonError::NotLive);
}

#[test]
fn trade_after_stage_close_before_crank_rejected() {
    let (mut env, league, players) = live_league(4, 2);
    let start_ts = env.league(league).start_ts;

    env.warp_to(start_ts + STAGE_SECS);
    env.set_default_prices();
    assert_anchor_err(
        env.try_trade(&players[0], league, MARKET_SOL, ONE_SOL),
        PerpathonError::StageClosed,
    );
}

#[test]
fn idle_and_bottom_quarter_cut() {
    let (mut env, league, players) = live_league(4, 2);

    // p0, p1 and p2 each trade 10,000 chips of notional; p3 sits out. p1
    // shorts, so a SOL rally leaves it with the lowest equity of the three
    // active players.
    env.trade(&players[0], league, MARKET_SOL, 100 * ONE_SOL);
    env.trade(&players[1], league, MARKET_SOL, -100 * ONE_SOL);
    env.trade(&players[2], league, MARKET_SOL, 100 * ONE_SOL);
    advance_to_checkpoint(&mut env, league, 120_000_000);
    env.run_checkpoint(league);

    let state = env.league(league);
    assert_eq!(state.checkpoints_done, 1);
    assert_eq!(state.status, LIVE);
    // ceil(3 * 25%) = 1 active player is cut (p1), plus the idle p3 (whose
    // untouched 10_000 chips outrank p1's).
    assert_eq!(state.players[1].status, CUT);
    assert_eq!(state.players[3].status, CUT);
    assert_eq!(state.players[1].out_at_checkpoint, 0);
    assert_eq!(state.players[3].out_at_checkpoint, 0);
    assert_eq!(state.players[0].status, ALIVE);
    assert_eq!(state.players[2].status, ALIVE);
    // A new stage starts clean for the survivors.
    assert_eq!(state.players[0].stage_notional, 0);
    assert_eq!(state.players[2].stage_notional, 0);
}

/// Only a full stack of notional traded within the stage (10,000 chips,
/// summed over the stage's trades) makes a player active; anything less is
/// idle and cut first, however good their equity.
#[test]
fn activity_needs_a_full_stack_of_notional() {
    let (mut env, league, players) = live_league(5, 2);

    // SOL at 100:
    // - p0 longs 100 SOL in one trade: exactly 10,000 chips;
    // - p1 longs 50 SOL twice: 5,000 + 5,000 chips;
    // - p2 shorts 99.99 SOL: 9,999 chips, just short;
    // - p3 does not trade;
    // - p4 longs 120 SOL: 12,000 chips.
    env.trade(&players[0], league, MARKET_SOL, 100 * ONE_SOL);
    env.trade(&players[1], league, MARKET_SOL, 50 * ONE_SOL);
    env.trade(&players[1], league, MARKET_SOL, 50 * ONE_SOL);
    env.trade(&players[2], league, MARKET_SOL, -99_990_000);
    env.trade(&players[4], league, MARKET_SOL, 120 * ONE_SOL);
    let state = env.league(league);
    let traded: Vec<u64> = state.players[..5]
        .iter()
        .map(|p| p.stage_notional)
        .collect();
    assert_eq!(
        traded,
        [
            ACTIVE_STAGE_NOTIONAL_E6,
            ACTIVE_STAGE_NOTIONAL_E6,
            ACTIVE_STAGE_NOTIONAL_E6 - 1_000_000,
            0,
            12_000_000_000
        ]
    );

    // SOL falls to 99. Equities: p0 and p1 9,895 chips, p2 (short) about
    // 10,095, p3 10,000, p4 9,874.
    advance_to_checkpoint(&mut env, league, 99_000_000);
    env.run_checkpoint(league);

    let state = env.league(league);
    // p2 has the best equity but is idle, like p3: both are cut. Of the
    // three active players, ceil(3 * 25%) = 1 is cut: p4, the lowest.
    assert_eq!(state.players[2].status, CUT);
    assert_eq!(state.players[3].status, CUT);
    assert_eq!(state.players[4].status, CUT);
    assert_eq!(state.players[0].status, ALIVE);
    assert_eq!(state.players[1].status, ALIVE);
    // The survivors start the next stage at zero.
    assert_eq!(state.players[0].stage_notional, 0);
    assert_eq!(state.players[1].stage_notional, 0);
}

#[test]
fn checkpoint_liquidates_underwater_players_before_ranking() {
    let (mut env, league, players) = live_league(4, 2);

    env.trade(&players[0], league, MARKET_SOL, NINETEEN_X_SOL);
    env.trade(&players[1], league, MARKET_SOL, -100 * ONE_SOL);
    env.trade(&players[2], league, MARKET_SOL, 100 * ONE_SOL);
    env.trade(&players[3], league, MARKET_SOL, 200 * ONE_SOL);
    advance_to_checkpoint(&mut env, league, SOL_CRASH_E6);
    let done = env.run_checkpoint(league);
    assert_eq!(
        emitted::<CheckpointEvent>(&done),
        [CheckpointEvent {
            league,
            index: 0,
            marks: [SOL_CRASH_E6, BTC_E6, ETH_E6],
            cut: vec![3],
            liquidated: vec![0],
            finished: false,
        }]
    );

    let state = env.league(league);
    // p0 is liquidated, not ranked: the one cut (ceil(3 * 25%)) is the
    // weakest of the remaining three, p3 (the biggest remaining long).
    let out = state.players[0];
    assert_eq!(out.status, LIQUIDATED);
    assert_eq!(out.out_at_checkpoint, 0);
    assert_eq!(out.cash, 0);
    assert!(out.positions.iter().all(|p| p.size == 0 && p.entry == 0));
    assert_eq!(state.players[3].status, CUT);
    assert_eq!(state.players[1].status, ALIVE);
    assert_eq!(state.players[2].status, ALIVE);

    // Liquidated players are owed nothing; the league is not finished anyway.
    assert_anchor_err(
        env.try_claim(&players[0], league),
        PerpathonError::NothingToClaim,
    );
}

#[test]
fn full_league_finishes_and_pays() {
    let (mut env, league, players) = finished_league();

    let state = env.league(league);
    assert_eq!(state.status, FINISHED);
    assert_eq!(state.checkpoints_done, 2);
    assert_eq!(state.players[3].status, CUT);
    assert_eq!(state.players[3].out_at_checkpoint, 0);
    assert_eq!(state.players[2].status, CUT);
    assert_eq!(state.players[2].out_at_checkpoint, 1);

    // Cut players leave with their equity at their checkpoint's marks, as
    // chips, positions closed:
    // p3: 9_990_000_000 cash + 200 SOL short from 100 to 110: - 2_000_000_000.
    // p2: 9_989_500_000 cash + 200 SOL short from 105 to 107: - 400_000_000.
    assert_eq!(state.players[3].final_equity, 7_990_000_000);
    assert_eq!(state.players[2].final_equity, 9_589_500_000);
    for slot in &state.players[2..4] {
        assert_eq!(slot.cash, slot.final_equity);
        assert!(slot.positions.iter().all(|p| p.size == 0 && p.entry == 0));
    }

    // Survivors: positions closed at the final marks, chips = final equity.
    // p0: 9_984_500_000 cash (fees 10 + 5.5 chips) + 300 SOL long from
    //     103.333333 to 107: + 1_100_000_100.
    // p1: 9_989_500_000 cash (fees 5 + 5.5 chips) + 200 SOL long from 105 to
    //     107: + 400_000_000.
    assert_eq!(state.players[0].status, SURVIVOR);
    assert_eq!(state.players[1].status, SURVIVOR);
    assert_eq!(state.players[0].final_equity, 11_084_500_100);
    assert_eq!(state.players[1].final_equity, 10_389_500_000);
    for slot in &state.players[..2] {
        assert_eq!(slot.cash, slot.final_equity);
        assert!(slot.positions.iter().all(|p| p.size == 0 && p.entry == 0));
    }
    let total = 11_084_500_100u64 + 10_389_500_000;
    assert_eq!(state.total_final_equity, total);

    // Every survivor claims their pro-rata share of the 38_000_000.
    let vault = vault_of(&league);
    assert_eq!(env.token_balance(vault), 4 * BUY_IN);
    let mut paid = 0;
    for (index, player) in players.iter().enumerate().take(2) {
        let want = expected_payout(state.players[index].final_equity, total);
        let claimed = env.claim(player, league);
        assert_eq!(
            emitted::<ClaimEvent>(&claimed),
            [ClaimEvent {
                league,
                player: player.pubkey(),
                amount: want,
            }]
        );
        let balance = env.token_balance(musdc_ata(&player.pubkey()));
        assert_eq!(balance, FUNDS - BUY_IN + want, "survivor {index} payout");
        paid += want;
    }
    assert!(paid <= 38_000_000);
    // Better equity, bigger share.
    assert!(
        env.token_balance(musdc_ata(&players[0].pubkey()))
            > env.token_balance(musdc_ata(&players[1].pubkey()))
    );

    // The creator takes 5% of the pot, once.
    let creator = env.creator.clone();
    let creator_token = env.create_token_account(&creator);
    env.claim_creator_fee(&creator, league);
    assert_eq!(env.token_balance(creator_token), CREATOR_FEE);

    // Only rounding dust is left in the vault, at most 1 unit per survivor.
    let dust = env.token_balance(vault);
    assert_eq!(dust, 4 * BUY_IN - CREATOR_FEE - paid);
    assert!(dust <= 2, "dust {dust}");

    // A second claim and a cut player's claim.
    assert_anchor_err(
        env.try_claim(&players[0], league),
        PerpathonError::AlreadyClaimed,
    );
    assert_anchor_err(
        env.try_claim(&players[2], league),
        PerpathonError::NothingToClaim,
    );
    assert_anchor_err(
        env.try_claim(&players[3], league),
        PerpathonError::NothingToClaim,
    );
    // A wallet that never joined.
    let stranger = env.new_funded_player(0);
    assert_anchor_err(
        env.try_claim(&stranger, league),
        PerpathonError::NothingToClaim,
    );
    assert_eq!(env.token_balance(vault), dust);

    // The league is over: no more checkpoints or trades.
    assert_anchor_err(env.try_run_checkpoint(league), PerpathonError::NotLive);
    assert_anchor_err(
        env.try_trade(&players[0], league, MARKET_SOL, ONE_SOL),
        PerpathonError::NotLive,
    );
}

#[test]
fn claim_before_the_league_finishes_is_nothing_to_claim() {
    let mut env = TestEnv::new();
    let start_ts = env.now() + ONE_HOUR;
    let league = env.create_league(env.default_params(start_ts));
    let alice = env.new_funded_player(FUNDS);
    let bob = env.new_funded_player(FUNDS);
    env.join(&alice, league);
    env.join(&bob, league);

    // Registration.
    assert_anchor_err(
        env.try_claim(&alice, league),
        PerpathonError::NothingToClaim,
    );

    // Live.
    env.warp_to(start_ts);
    env.start_league(league);
    assert_anchor_err(env.try_claim(&bob, league), PerpathonError::NothingToClaim);
    assert_eq!(env.token_balance(vault_of(&league)), 2 * BUY_IN);
    assert_eq!(env.league(league).players[0].claimed, 0);
}

#[test]
fn creator_fee_requires_a_finished_league() {
    let (mut env, league, _players) = live_league(4, 2);
    let creator = env.creator.clone();
    env.create_token_account(&creator);

    assert_anchor_err(
        env.try_claim_creator_fee(&creator, league),
        PerpathonError::NotFinished,
    );

    // A cancelled league refunds buy-ins and pays no creator fee.
    let mut env = TestEnv::new();
    let start_ts = env.now() + ONE_HOUR;
    let league = env.create_league(env.default_params(start_ts));
    let solo = env.new_funded_player(FUNDS);
    env.join(&solo, league);
    env.warp_to(start_ts);
    env.start_league(league);
    assert_eq!(env.league(league).status, CANCELLED);
    let creator = env.creator.clone();
    env.create_token_account(&creator);
    assert_anchor_err(
        env.try_claim_creator_fee(&creator, league),
        PerpathonError::NotFinished,
    );
}

#[test]
fn creator_fee_is_paid_once_and_only_to_the_creator() {
    let (mut env, league, players) = finished_league();
    let creator = env.creator.clone();
    let creator_token = env.create_token_account(&creator);
    let vault = vault_of(&league);

    // A player cannot sign as the creator.
    assert_framework_err(
        env.try_claim_creator_fee(&players[0], league),
        ErrorCode::ConstraintHasOne,
    );
    assert_eq!(env.token_balance(creator_token), 0);
    assert_eq!(env.league(league).creator_fee_claimed, 0);

    env.claim_creator_fee(&creator, league);
    assert_eq!(env.token_balance(creator_token), CREATOR_FEE);
    assert_eq!(env.token_balance(vault), 4 * BUY_IN - CREATOR_FEE);
    assert_eq!(env.league(league).creator_fee_claimed, 1);

    assert_anchor_err(
        env.try_claim_creator_fee(&creator, league),
        PerpathonError::AlreadyClaimed,
    );
    assert_eq!(env.token_balance(creator_token), CREATOR_FEE);
    assert_eq!(env.token_balance(vault), 4 * BUY_IN - CREATOR_FEE);
}

#[test]
fn cancelled_league_refunds() {
    let mut env = TestEnv::new();
    let start_ts = env.now() + ONE_HOUR;
    let league = env.create_league(env.default_params(start_ts));
    let solo = env.new_funded_player(FUNDS);
    env.join(&solo, league);
    env.warp_to(start_ts);
    env.start_league(league);
    assert_eq!(env.league(league).status, CANCELLED);
    assert_eq!(env.league(league).stage_start_ts, 0);

    let token = musdc_ata(&solo.pubkey());
    let vault = vault_of(&league);
    assert_eq!(env.token_balance(token), FUNDS - BUY_IN);
    assert_eq!(env.token_balance(vault), BUY_IN);

    let claimed = env.claim(&solo, league);
    assert_eq!(
        emitted::<ClaimEvent>(&claimed),
        [ClaimEvent {
            league,
            player: solo.pubkey(),
            amount: BUY_IN,
        }]
    );
    assert_eq!(env.token_balance(token), FUNDS);
    assert_eq!(env.token_balance(vault), 0);
    assert_eq!(env.league(league).players[0].claimed, 1);

    assert_anchor_err(env.try_claim(&solo, league), PerpathonError::AlreadyClaimed);
    assert_eq!(env.token_balance(token), FUNDS);

    // Not a joined player: nothing to refund.
    let stranger = env.new_funded_player(0);
    assert_anchor_err(
        env.try_claim(&stranger, league),
        PerpathonError::NothingToClaim,
    );
}

#[test]
fn no_survivors_splits_equally() {
    let (mut env, league, players) = live_league(4, 2);

    // Everyone goes 19x long and SOL crashes: the first checkpoint liquidates
    // them all.
    for player in &players {
        env.trade(player, league, MARKET_SOL, NINETEEN_X_SOL);
    }
    advance_to_checkpoint(&mut env, league, SOL_CRASH_E6);
    env.run_checkpoint(league);
    let state = env.league(league);
    assert_eq!(state.status, LIVE);
    assert!(state.players[..4].iter().all(|p| p.status == LIQUIDATED));

    // The last checkpoint runs with nobody left: FINISHED with no survivors.
    advance_to_checkpoint(&mut env, league, SOL_CRASH_E6);
    env.run_checkpoint(league);
    let state = env.league(league);
    assert_eq!(state.status, FINISHED);
    assert_eq!(state.checkpoints_done, 2);
    assert_eq!(state.total_final_equity, 0);

    // The pot is not stranded: every joined player gets an equal share of the
    // distributable 38_000_000, whatever their status.
    let vault = vault_of(&league);
    for player in &players {
        env.claim(player, league);
        assert_eq!(
            env.token_balance(musdc_ata(&player.pubkey())),
            FUNDS - BUY_IN + 9_500_000
        );
    }
    let creator = env.creator.clone();
    let creator_token = env.create_token_account(&creator);
    env.claim_creator_fee(&creator, league);
    assert_eq!(env.token_balance(creator_token), CREATOR_FEE);
    assert_eq!(env.token_balance(vault), 0);

    assert_anchor_err(
        env.try_claim(&players[0], league),
        PerpathonError::AlreadyClaimed,
    );
}

/// Cut players leave with a final equity on record, but the pot is shared by
/// final equity among survivors only. With no survivor every joined player,
/// cut ones included, still gets an equal share.
#[test]
fn cut_then_no_survivors_still_splits_equally() {
    let (mut env, league, players) = live_league(4, 2);

    // Stage 1: nobody trades. All tied, so p0 (the earliest) stays and p1,
    // p2 and p3 are cut, each with their 10,000 chips on record.
    advance_to_checkpoint(&mut env, league, 100_000_000);
    env.run_checkpoint(league);
    let state = env.league(league);
    assert!(state.players[1..4]
        .iter()
        .all(|p| p.status == CUT && p.final_equity == START_CHIPS));

    // Stage 2: p0 goes 19x long and SOL crashes: the last checkpoint
    // liquidates the only player left.
    env.trade(&players[0], league, MARKET_SOL, NINETEEN_X_SOL);
    advance_to_checkpoint(&mut env, league, SOL_CRASH_E6);
    let done = env.run_checkpoint(league);
    assert_eq!(
        emitted::<CheckpointEvent>(&done),
        [CheckpointEvent {
            league,
            index: 1,
            marks: [SOL_CRASH_E6, BTC_E6, ETH_E6],
            cut: vec![],
            liquidated: vec![0],
            finished: true,
        }]
    );
    let state = env.league(league);
    assert_eq!(state.status, FINISHED);
    assert_eq!(state.players[0].status, LIQUIDATED);
    assert_eq!(state.total_final_equity, 0);

    // Equal shares of the distributable 38_000_000, for all four.
    for player in &players {
        env.claim(player, league);
        assert_eq!(
            env.token_balance(musdc_ata(&player.pubkey())),
            FUNDS - BUY_IN + 9_500_000
        );
    }
}

#[test]
fn run_checkpoint_stale_price_rejected() {
    let (mut env, league, players) = live_league(4, 2);
    env.trade(&players[0], league, MARKET_SOL, ONE_SOL);
    advance_to_checkpoint(&mut env, league, 100_000_000);
    let now = env.now();
    env.set_price(MARKET_SOL, 100_000_000, now - 61);

    let before = env.svm.get_account(&league).unwrap().data;
    assert_anchor_err(env.try_run_checkpoint(league), PerpathonError::StalePrice);
    let after = env.svm.get_account(&league).unwrap().data;
    assert!(before == after, "a rejected checkpoint changed the league");
    assert_eq!(env.league(league).checkpoints_done, 0);

    // The same checkpoint goes through with a fresh price.
    set_sol_now(&mut env, 100_000_000);
    env.run_checkpoint(league);
    assert_eq!(env.league(league).checkpoints_done, 1);
}

#[test]
fn liquidate_stale_price_rejected() {
    let (mut env, league, players) = live_league(2, 2);
    env.trade(&players[0], league, MARKET_SOL, NINETEEN_X_SOL);

    // Underwater at 95.5, but the price is 61 s old: it cannot be used.
    let now = env.now();
    env.set_price(MARKET_SOL, SOL_CRASH_E6, now - 61);
    assert_anchor_err(env.try_liquidate(league, 0), PerpathonError::StalePrice);
    assert_eq!(env.league(league).players[0].status, ALIVE);

    // With a fresh price the same liquidation succeeds.
    set_sol_now(&mut env, SOL_CRASH_E6);
    env.liquidate(league, 0);
    assert_eq!(env.league(league).players[0].status, LIQUIDATED);
}

#[test]
fn payouts_reject_foreign_token_accounts() {
    let (mut env, league, players) = finished_league();
    let creator = env.creator.clone();
    let creator_token = env.create_token_account(&creator);
    // Another league has a vault of its own, holding another pot.
    let mut params = env.default_params(env.now() + ONE_HOUR);
    params.league_id = DEFAULT_LEAGUE_ID + 1;
    let other = env.create_league(params);

    let vault = vault_of(&league);
    let other_vault = vault_of(&other);
    let alice_token = musdc_ata(&players[0].pubkey());
    let bob_token = musdc_ata(&players[1].pubkey());

    // A payout cannot be sent to someone else's token account.
    assert_framework_err(
        env.try_claim_with_token_accounts(&players[0], league, vault, bob_token),
        ErrorCode::ConstraintTokenOwner,
    );
    assert_framework_err(
        env.try_claim_creator_fee_with_token_accounts(&creator, league, vault, alice_token),
        ErrorCode::ConstraintTokenOwner,
    );
    // Nor can it be drawn from a vault that is not this league's: another
    // league's, or the claimant's own token account.
    assert_framework_err(
        env.try_claim_with_token_accounts(&players[0], league, other_vault, alice_token),
        ErrorCode::ConstraintTokenOwner,
    );
    assert_framework_err(
        env.try_claim_with_token_accounts(&players[0], league, bob_token, alice_token),
        ErrorCode::ConstraintTokenOwner,
    );
    assert_framework_err(
        env.try_claim_creator_fee_with_token_accounts(&creator, league, other_vault, creator_token),
        ErrorCode::ConstraintTokenOwner,
    );

    // Nothing moved and nothing was marked paid; the honest claims still work.
    assert_eq!(env.token_balance(vault), 4 * BUY_IN);
    assert_eq!(env.token_balance(other_vault), 0);
    let state = env.league(league);
    assert_eq!(state.players[0].claimed, 0);
    assert_eq!(state.creator_fee_claimed, 0);
    env.claim(&players[0], league);
    env.claim_creator_fee(&creator, league);
}

/// The CU the runtime grants an instruction unless the transaction asks for
/// more.
const DEFAULT_CU_LIMIT: u64 = 200_000;

/// Plays a 48-player league where every alive player trades each stage, then
/// cranks every checkpoint with prices moving. Returns each checkpoint's CU.
/// No compute budget instruction is added: the default limit has to be enough.
fn run_48_player_league(num_checkpoints: u8) -> (TestEnv, Pubkey, Vec<u64>) {
    const PLAYERS: usize = 48;
    let (mut env, league, players) = live_league(PLAYERS, num_checkpoints);
    let mut compute_units = Vec::new();

    for stage in 0..i64::from(num_checkpoints) {
        // Every alive player trades 11,000 to 15,000 chips of notional (at
        // the default prices; at least 10,890 at stage 2's), enough to be
        // active, in a rotating market, long or short, so every slot has
        // real equity to compute and rank.
        let state = env.league(league);
        for (index, player) in players.iter().enumerate() {
            if state.players[index].status != ALIVE {
                continue;
            }
            let (market, unit) = match index % 3 {
                0 => (MARKET_SOL, 10_000_000),
                1 => (MARKET_BTC, 10_000),
                _ => (MARKET_ETH, 250_000),
            };
            let size = unit * (11 + i64::try_from(index % 5).unwrap());
            env.trade(
                player,
                league,
                market,
                if index % 2 == 0 { size } else { -size },
            );
        }

        // Prices move, so equities differ between players.
        let due = env.league(league).next_checkpoint_ts();
        env.warp_to(due);
        let now = env.now();
        env.set_price(MARKET_SOL, (105 - 7 * stage) * 1_000_000, now);
        env.set_price(MARKET_BTC, (99_000 + 2_000 * stage) * 1_000_000, now);
        env.set_price(MARKET_ETH, (4_100 - 150 * stage) * 1_000_000, now);
        let done = env.run_checkpoint(league);
        compute_units.push(done.compute_units_consumed);
    }
    (env, league, compute_units)
}

#[test]
fn checkpoint_with_48_players_fits_compute() {
    // Two stages: 48 alive and 12 cut (cut only), then 36 alive, 9 cut and 27
    // finalised.
    let (env, league, units) = run_48_player_league(2);
    println!("run_checkpoint CU, 48 alive, cut: {}", units[0]);
    println!("run_checkpoint CU, 36 alive, cut and finish: {}", units[1]);
    let state = env.league(league);
    assert_eq!(state.status, FINISHED);
    let survivors: Vec<_> = state.players[..48]
        .iter()
        .filter(|p| p.status == SURVIVOR)
        .collect();
    assert_eq!(survivors.len(), 27);
    let sum: i64 = survivors.iter().map(|p| p.final_equity).sum();
    assert_eq!(state.total_final_equity, u64::try_from(sum).unwrap());
    assert!(units.iter().all(|cu| *cu < DEFAULT_CU_LIMIT), "{units:?}");

    // The heaviest single checkpoint: all 48 alive and active, 12 cut and the
    // other 36 finalised in the same call.
    let (env, league, units) = run_48_player_league(1);
    println!("run_checkpoint CU, 48 alive, cut and finish: {}", units[0]);
    let state = env.league(league);
    assert_eq!(state.status, FINISHED);
    let survivors = state.players[..48]
        .iter()
        .filter(|p| p.status == SURVIVOR)
        .count();
    assert_eq!(survivors, 36);
    assert!(units[0] < DEFAULT_CU_LIMIT, "{units:?}");
}
