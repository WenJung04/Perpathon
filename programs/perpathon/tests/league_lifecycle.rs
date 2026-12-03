mod common;

use {
    anchor_lang::prelude::Pubkey,
    common::*,
    perpathon::{
        constants::{LEAGUE_SEED, MARKET_AUTH_SEED, MAX_PLAYERS},
        errors::PerpathonError,
        state::{ALIVE, CANCELLED, LIVE, REGISTRATION},
    },
    solana_signer::Signer,
};

const BUY_IN: u64 = 10_000_000;
const ONE_HOUR: i64 = 3_600;

/// An env with one registration-phase league (default params) starting in an hour.
fn env_with_league() -> (TestEnv, Pubkey, i64) {
    let mut env = TestEnv::new();
    let start_ts = env.now() + ONE_HOUR;
    let league = env.create_league(env.default_params(start_ts));
    (env, league, start_ts)
}

#[test]
fn create_and_join_two_players() {
    let (mut env, league, start_ts) = env_with_league();
    let alice = env.new_funded_player(100_000_000);
    let bob = env.new_funded_player(100_000_000);
    env.join(&alice, league);
    env.join(&bob, league);

    let state = env.league(league);
    assert_eq!(state.pot, 20_000_000);
    assert_eq!(state.player_count, 2);
    assert_eq!(state.status, REGISTRATION);
    assert_eq!(state.start_ts, start_ts);
    for (index, player) in [&alice, &bob].into_iter().enumerate() {
        let slot = &state.players[index];
        assert_eq!(slot.owner, player.pubkey());
        assert_eq!(slot.status, ALIVE);
        assert_eq!(slot.cash, 10_000_000_000);
        assert_eq!(usize::from(slot.join_index), index);
        assert_eq!(state.slot_of(&player.pubkey()), Some(index));
    }
    assert_eq!(env.token_balance(vault_of(&league)), 20_000_000);
    assert_eq!(
        env.token_balance(musdc_ata(&alice.pubkey())),
        100_000_000 - BUY_IN
    );
}

#[test]
fn create_league_records_params_and_funds_market_authority() {
    let mut env = TestEnv::new();
    let mut params = env.default_params(env.now() + ONE_HOUR);
    params.market_budget_lamports = 300_000_000;
    let league = env.create_league(params.clone());

    let state = env.league(league);
    assert_eq!(state.creator, env.creator.pubkey());
    assert_eq!(state.mint, MUSDC);
    assert_eq!(state.league_id, params.league_id);
    assert_eq!(state.buy_in, params.buy_in);
    assert_eq!(state.checkpoint_interval, params.checkpoint_interval);
    assert_eq!(state.num_checkpoints, params.num_checkpoints);
    assert_eq!(state.cut_bps, params.cut_bps);
    assert_eq!(state.max_leverage, params.max_leverage);
    assert_eq!(state.maint_bps, params.maint_bps);
    assert_eq!(state.creator_fee_bps, params.creator_fee_bps);
    assert_eq!(state.status, REGISTRATION);
    assert_eq!(state.pot, 0);
    assert_eq!(state.checkpoints_done, 0);
    // No stage yet; the end is the nominal one until the league starts.
    assert_eq!(state.stage_start_ts, 0);
    assert_eq!(state.end_ts(), params.start_ts + 4 * 600);
    let (_, league_bump) = Pubkey::find_program_address(
        &[
            LEAGUE_SEED,
            env.creator.pubkey().as_ref(),
            &params.league_id.to_le_bytes(),
        ],
        &perpathon::ID,
    );
    let (_, auth_bump) =
        Pubkey::find_program_address(&[MARKET_AUTH_SEED, league.as_ref()], &perpathon::ID);
    assert_eq!((state.bump, state.auth_bump), (league_bump, auth_bump));
    assert_eq!(
        env.svm.get_balance(&market_authority_pda(&league)),
        Some(300_000_000)
    );
    assert_eq!(env.token_balance(vault_of(&league)), 0);
}

#[test]
fn join_twice_fails_already_joined() {
    let (mut env, league, _) = env_with_league();
    let alice = env.new_funded_player(100_000_000);
    env.join(&alice, league);

    assert_anchor_err(env.try_join(&alice, league), PerpathonError::AlreadyJoined);
    let state = env.league(league);
    assert_eq!(state.player_count, 1);
    assert_eq!(state.pot, BUY_IN);
}

#[test]
fn forty_ninth_player_fails_league_full() {
    let (mut env, league, _) = env_with_league();
    for _ in 0..MAX_PLAYERS {
        let player = env.new_funded_player(BUY_IN);
        env.join(&player, league);
    }
    assert_eq!(env.league(league).player_count, 48);

    let late = env.new_funded_player(BUY_IN);
    assert_anchor_err(env.try_join(&late, league), PerpathonError::LeagueFull);
    let state = env.league(league);
    assert_eq!(state.player_count, 48);
    assert_eq!(state.pot, 48 * BUY_IN);
    assert_eq!(state.slot_of(&late.pubkey()), None);
}

#[test]
fn join_after_start_fails() {
    let (mut env, league, start_ts) = env_with_league();
    let alice = env.new_funded_player(100_000_000);
    env.warp_to(start_ts);

    assert_anchor_err(
        env.try_join(&alice, league),
        PerpathonError::RegistrationClosed,
    );
    assert_eq!(env.league(league).player_count, 0);
}

#[test]
fn start_with_one_player_cancels() {
    let (mut env, league, start_ts) = env_with_league();
    let alice = env.new_funded_player(100_000_000);
    env.join(&alice, league);
    env.warp_to(start_ts);

    env.start_league(league);
    assert_eq!(env.league(league).status, CANCELLED);
    // A league that never started has no stage.
    assert_eq!(env.league(league).stage_start_ts, 0);
}

#[test]
fn start_with_two_goes_live() {
    let (mut env, league, start_ts) = env_with_league();
    let alice = env.new_funded_player(100_000_000);
    let bob = env.new_funded_player(100_000_000);
    env.join(&alice, league);
    env.join(&bob, league);
    env.warp_to(start_ts);
    // 4 stages of 600 s, nominally.
    assert_eq!(env.league(league).end_ts(), start_ts + 4 * 600);

    env.start_league(league);
    let state = env.league(league);
    assert_eq!(state.status, LIVE);
    // The first stage begins when the league starts; started on time, the
    // projected end is the nominal one.
    assert_eq!(state.stage_start_ts, start_ts);
    assert_eq!(state.next_checkpoint_ts(), start_ts + 600);
    assert_eq!(state.end_ts(), start_ts + 4 * 600);
}

#[test]
fn start_before_start_ts_fails() {
    let (mut env, league, start_ts) = env_with_league();
    let alice = env.new_funded_player(100_000_000);
    let bob = env.new_funded_player(100_000_000);
    env.join(&alice, league);
    env.join(&bob, league);
    env.warp_to(start_ts - 1);

    assert_anchor_err(env.try_start_league(league), PerpathonError::TooEarly);
    assert_eq!(env.league(league).status, REGISTRATION);
}

#[test]
fn start_twice_fails_already_started() {
    let (mut env, league, start_ts) = env_with_league();
    let alice = env.new_funded_player(100_000_000);
    let bob = env.new_funded_player(100_000_000);
    env.join(&alice, league);
    env.join(&bob, league);
    env.warp_to(start_ts);
    env.start_league(league);

    assert_anchor_err(env.try_start_league(league), PerpathonError::AlreadyStarted);
    assert_eq!(env.league(league).status, LIVE);
}

#[test]
fn invalid_params_rejected() {
    let mut env = TestEnv::new();
    let mut params = env.default_params(env.now() + ONE_HOUR);
    // 500 bps maintenance x 21 leverage > 10_000.
    params.maint_bps = 500;
    params.max_leverage = 21;

    assert_anchor_err(env.try_create_league(params), PerpathonError::InvalidParams);
}
