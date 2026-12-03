//! Spectator markets: `create_spectator_market` and `resolve_spectator_market`
//! create and settle pm-AMM binary markets ("Will this player survive to the
//! finish?") by CPI, signed by the league's `market_authority` PDA. They run
//! against the pm-AMM and Metaplex Token Metadata programs dumped from devnet;
//! liquidity, bets and claims go straight to pm-AMM.

mod common;

use {
    anchor_lang::{error::ErrorCode, prelude::Pubkey},
    anchor_spl::associated_token::get_associated_token_address,
    common::*,
    litesvm_token::CreateMint,
    perpathon::{
        constants::MARKET_SOL,
        errors::PerpathonError,
        pm_amm::types::{Side, SwapDirection},
        state::{ALIVE, CANCELLED, CUT, FINISHED, LIQUIDATED, LIVE, REGISTRATION, SURVIVOR},
    },
    solana_keypair::Keypair,
    solana_signer::Signer,
};

const ONE_HOUR: i64 = 3_600;
/// mUSDC each test wallet starts with.
const FUNDS: u64 = 100_000_000;
/// A stage lasts 600 s and the leagues here have 2, so a market created at
/// the start closes 1_200 s later, past pm-AMM's 300 s minimum duration.
const STAGE_SECS: i64 = 600;
const NUM_CHECKPOINTS: u8 = 2;
/// SOL given to the market authority, enough for several markets.
const MARKET_BUDGET: u64 = 500_000_000;
/// pm-AMM's minimum market duration: `end_ts` must be later than now + 300.
const PM_AMM_MIN_DURATION_SECS: i64 = 300;
/// The keeper's seed liquidity per market (50 mUSDC).
const LIQUIDITY: u64 = 50_000_000;
/// The spectator's bet per market (10 mUSDC).
const BET: u64 = 10_000_000;
/// pm-AMM's 2% fee on a `BET`, split 50/50 between the DAO and the market
/// authority.
const BET_FEE_HALF: u64 = BET / 100;
/// One SOL of position size (base asset e6).
const ONE_SOL: i64 = 1_000_000;
/// A 19x long on SOL at 100: liquidatable once SOL falls to 95.5.
const NINETEEN_X_SOL: i64 = 1_900 * ONE_SOL;
const SOL_CRASH_E6: i64 = 95_500_000;

/// The pm-AMM market id these tests give the market of `slot`.
fn market_id(slot: u8) -> u64 {
    7_000 + u64::from(slot)
}

/// The pm-AMM market account of `slot`'s market.
fn market_of(slot: u8) -> Pubkey {
    MarketAccounts::derive(market_id(slot)).market
}

/// A league in registration, starting in an hour, with 2 checkpoints of 600 s,
/// a 0.5 SOL market budget and `players` joined (slot i = `players[i]`).
fn registration_league(players: usize) -> (TestEnv, Pubkey, Vec<Keypair>) {
    let mut env = TestEnv::new();
    let start_ts = env.now() + ONE_HOUR;
    let mut params = env.default_params(start_ts);
    params.checkpoint_interval = STAGE_SECS;
    params.num_checkpoints = NUM_CHECKPOINTS;
    params.market_budget_lamports = MARKET_BUDGET;
    let league = env.create_league(params);
    let wallets: Vec<Keypair> = (0..players).map(|_| env.new_funded_player(FUNDS)).collect();
    for wallet in &wallets {
        env.join(wallet, league);
    }
    (env, league, wallets)
}

/// `registration_league`, started on time: LIVE, the clock at `start_ts` and
/// fresh default prices.
fn live_league(players: usize) -> (TestEnv, Pubkey, Vec<Keypair>) {
    let (mut env, league, wallets) = registration_league(players);
    let start_ts = env.league(league).start_ts;
    env.warp_to(start_ts);
    env.start_league(league);
    env.set_default_prices();
    (env, league, wallets)
}

/// Warps to the moment the next checkpoint is due, with fresh default prices
/// except SOL, which is published at `sol_e6`.
fn advance_to_checkpoint(env: &mut TestEnv, league: Pubkey, sol_e6: i64) {
    let due = env.league(league).next_checkpoint_ts();
    env.warp_to(due);
    env.set_default_prices();
    env.set_price(MARKET_SOL, sol_e6, due);
}

/// Runs every remaining checkpoint on time, without trades: the earliest
/// joiner survives and every other player is cut.
fn finish_without_trades(env: &mut TestEnv, league: Pubkey) {
    while env.league(league).status == LIVE {
        advance_to_checkpoint(env, league, 100_000_000);
        env.run_checkpoint(league);
    }
}

/// `owner`'s associated token account for `mint`.
fn token_account(owner: &Keypair, mint: &Pubkey) -> Pubkey {
    get_associated_token_address(&owner.pubkey(), mint)
}

#[test]
fn survivor_market_resolves_yes_and_cut_market_no() {
    let (mut env, league, players) = live_league(4);
    let authority = market_authority_pda(&league);
    let budget = env.lamports(&authority);

    // 1. The creator opens markets on slots 0 and 1; they close when the
    //    league is due to end.
    env.create_spectator_market(league, 0, market_id(0));
    env.create_spectator_market(league, 1, market_id(1));
    let state = env.league(league);
    let end_ts = state.end_ts();
    assert_eq!(end_ts, state.start_ts + 2 * STAGE_SECS);
    for slot in 0..2u8 {
        assert_eq!(
            state.players[usize::from(slot)].spectator_market,
            market_of(slot)
        );
        let market = env.pm_market(market_of(slot));
        assert_eq!(market.authority, authority);
        assert_eq!(market.market_id, market_id(slot));
        assert_eq!(market.collateral_mint, MUSDC);
        assert_eq!(market.end_ts, end_ts);
        assert_eq!(market.initial_price_bps, SPECTATOR_INITIAL_PRICE_BPS);
        let name = format!("PRP{DEFAULT_LEAGUE_ID}-S{slot}");
        assert_eq!(&market.name[..name.len()], name.as_bytes());
        assert!(market.name[name.len()..].iter().all(|byte| *byte == 0));
        assert!(!market.resolved);
        assert_eq!(market.winning_side, 0);
    }
    assert!(state.players[2..]
        .iter()
        .all(|slot| slot.spectator_market == Pubkey::default()));
    // The market authority paid the rent of both markets from its budget.
    assert!(env.lamports(&authority) < budget);

    // 2. A keeper seeds both markets and a spectator buys YES on both players.
    let keeper = env.new_funded_player(FUNDS);
    env.deposit_liquidity(market_id(0), &keeper, LIQUIDITY);
    env.deposit_liquidity(market_id(1), &keeper, LIQUIDITY);
    let spectator = env.new_funded_player(FUNDS);
    let spectator_usdc = musdc_ata(&spectator.pubkey());
    env.swap(market_id(0), &spectator, SwapDirection::UsdcToYes, BET, 1);
    env.swap(market_id(1), &spectator, SwapDirection::UsdcToYes, BET, 1);
    assert_eq!(env.token_balance(spectator_usdc), FUNDS - 2 * BET);
    let yes_0 = token_account(&spectator, &MarketAccounts::derive(market_id(0)).yes_mint);
    let yes_1 = token_account(&spectator, &MarketAccounts::derive(market_id(1)).yes_mint);
    let yes_on_0 = env.token_balance(yes_0);
    let yes_on_1 = env.token_balance(yes_1);
    // YES trades below 1 mUSDC, so a bet buys more tokens than it costs.
    assert!(yes_on_0 > BET, "{yes_on_0}");
    assert!(yes_on_1 > BET, "{yes_on_1}");
    // pm-AMM split its 2% fee between the DAO and the market authority.
    assert_eq!(
        env.token_balance(musdc_ata(&PM_AMM_PROTOCOL_DAO)),
        2 * BET_FEE_HALF
    );
    assert_eq!(env.token_balance(musdc_ata(&authority)), 2 * BET_FEE_HALF);

    // 3. The league plays out (every trade is at least 10,000 chips of
    //    notional, so every trader is active):
    //    - stage 1 (SOL 100 to 110): p0 long 200, p1 short 200, p2 long 100,
    //      p3 short 100, so p1 is the bottom quarter and is cut;
    //    - stage 2 (SOL 110 to 115): p0 and p2 add 100 SOL long, p3 adds 100
    //      SOL short, so p3 is cut and p0 and p2 survive.
    env.trade(&players[0], league, MARKET_SOL, 200 * ONE_SOL);
    env.trade(&players[1], league, MARKET_SOL, -200 * ONE_SOL);
    env.trade(&players[2], league, MARKET_SOL, 100 * ONE_SOL);
    env.trade(&players[3], league, MARKET_SOL, -100 * ONE_SOL);
    advance_to_checkpoint(&mut env, league, 110_000_000);
    env.run_checkpoint(league);
    assert_eq!(env.league(league).players[1].status, CUT);
    env.trade(&players[0], league, MARKET_SOL, 100 * ONE_SOL);
    env.trade(&players[2], league, MARKET_SOL, 100 * ONE_SOL);
    env.trade(&players[3], league, MARKET_SOL, -100 * ONE_SOL);
    advance_to_checkpoint(&mut env, league, 115_000_000);
    env.run_checkpoint(league);
    let state = env.league(league);
    assert_eq!(state.status, FINISHED);
    assert_eq!(state.players[0].status, SURVIVOR);
    assert_eq!(state.players[1].status, CUT);

    // 4. After the markets' end anyone settles them from league state.
    env.warp_to(end_ts + 1);
    env.resolve_spectator_market(league, 0);
    env.resolve_spectator_market(league, 1);
    let survivor_market = env.pm_market(market_of(0));
    assert!(survivor_market.resolved);
    assert_eq!(survivor_market.winning_side, WINNING_SIDE_YES);
    let cut_market = env.pm_market(market_of(1));
    assert!(cut_market.resolved);
    assert_eq!(cut_market.winning_side, WINNING_SIDE_NO);
    // A settled market stays settled.
    assert_pm_amm_err(
        env.try_resolve_spectator_market(league, 0),
        PM_AMM_MARKET_ALREADY_RESOLVED,
    );

    // 5. The spectator claims: YES on the survivor pays 1 mUSDC per token,
    //    YES on the cut player pays nothing. pm-AMM burns the tokens and
    //    closes the emptied token accounts.
    let before = env.token_balance(spectator_usdc);
    env.claim_winnings(market_id(0), &spectator);
    assert_eq!(env.token_balance(spectator_usdc), before + yes_on_0);
    env.claim_winnings(market_id(1), &spectator);
    assert_eq!(env.token_balance(spectator_usdc), before + yes_on_0);
    assert!(!env.account_exists(&yes_0));
    assert!(!env.account_exists(&yes_1));
}

#[test]
fn non_creator_cannot_create_market() {
    let (mut env, league, players) = live_league(2);
    let budget = env.lamports(&market_authority_pda(&league));

    // A player of the league, and a wallet with no part in it.
    let stranger = Keypair::new();
    for signer in [&players[0], &stranger] {
        assert_anchor_err(
            env.try_create_spectator_market(signer, league, 0, market_id(0)),
            PerpathonError::Unauthorized,
        );
    }
    assert_eq!(
        env.league(league).players[0].spectator_market,
        Pubkey::default()
    );
    assert!(!env.account_exists(&market_of(0)));
    assert_eq!(env.lamports(&market_authority_pda(&league)), budget);
}

#[test]
fn resolve_before_finish_fails() {
    // In registration.
    let (mut env, league, _players) = registration_league(2);
    env.create_spectator_market(league, 0, market_id(0));
    assert_anchor_err(
        env.try_resolve_spectator_market(league, 0),
        PerpathonError::NotFinished,
    );

    // Live, even after the market's end (the last checkpoint is overdue).
    let start_ts = env.league(league).start_ts;
    env.warp_to(start_ts);
    env.start_league(league);
    let end_ts = env.pm_market(market_of(0)).end_ts;
    env.warp_to(end_ts + 1);
    assert_eq!(env.league(league).status, LIVE);
    assert_anchor_err(
        env.try_resolve_spectator_market(league, 0),
        PerpathonError::NotFinished,
    );
    assert!(!env.pm_market(market_of(0)).resolved);
}

#[test]
fn slot_eight_not_featured() {
    let (mut env, league, _players) = live_league(9);
    let creator = env.creator.clone();

    // Slot 8 is occupied but beyond the 8 featured slots.
    assert_anchor_err(
        env.try_create_spectator_market(&creator, league, 8, market_id(8)),
        PerpathonError::NotFeatured,
    );
    assert!(!env.account_exists(&market_of(8)));

    // Slot 7 is the last featured slot.
    env.create_spectator_market(league, 7, market_id(7));
    let state = env.league(league);
    assert_eq!(state.players[7].spectator_market, market_of(7));
    assert_eq!(state.players[8].spectator_market, Pubkey::default());
}

#[test]
fn create_during_registration_ok() {
    let (mut env, league, _players) = registration_league(2);
    let creator = env.creator.clone();
    let state = env.league(league);
    assert_eq!(state.status, REGISTRATION);

    // Slot 2 has no player yet.
    assert_anchor_err(
        env.try_create_spectator_market(&creator, league, 2, market_id(2)),
        PerpathonError::NotFeatured,
    );

    // The market closes at the league's nominal end.
    env.create_spectator_market(league, 0, market_id(0));
    assert_eq!(env.league(league).players[0].spectator_market, market_of(0));
    let market = env.pm_market(market_of(0));
    assert_eq!(market.end_ts, state.start_ts + 2 * STAGE_SECS);
    assert_eq!(market.authority, market_authority_pda(&league));

    // One market per player.
    assert_anchor_err(
        env.try_create_spectator_market(&creator, league, 0, market_id(100)),
        PerpathonError::MarketExists,
    );
    assert_eq!(env.league(league).players[0].spectator_market, market_of(0));

    // A player who joins later can be featured too.
    let late = env.new_funded_player(FUNDS);
    env.join(&late, league);
    env.create_spectator_market(league, 2, market_id(2));
    assert_eq!(env.league(league).players[2].spectator_market, market_of(2));
}

#[test]
fn cancelled_league_markets_resolve_no() {
    let (mut env, league, _players) = registration_league(1);
    env.create_spectator_market(league, 0, market_id(0));
    let end_ts = env.pm_market(market_of(0)).end_ts;

    // One player is too few: the league is cancelled at its start.
    let start_ts = env.league(league).start_ts;
    env.warp_to(start_ts);
    env.start_league(league);
    assert_eq!(env.league(league).status, CANCELLED);

    // No new markets on a cancelled league.
    let creator = env.creator.clone();
    assert_anchor_err(
        env.try_create_spectator_market(&creator, league, 0, market_id(100)),
        PerpathonError::NotLive,
    );

    // The league is over: the creator takes back the SOL budget, all of it.
    let authority = market_authority_pda(&league);
    let left = env.lamports(&authority);
    assert!(left > 0);
    env.create_token_account(&creator);
    let creator_sol = env.lamports(&creator.pubkey());
    env.sweep_market_authority(league, None);
    assert_eq!(env.lamports(&authority), 0);
    assert_eq!(env.lamports(&creator.pubkey()), creator_sol + left);

    // pm-AMM settles a market only once it has ended ...
    assert_pm_amm_err(
        env.try_resolve_spectator_market(league, 0),
        PM_AMM_MARKET_NOT_EXPIRED,
    );
    // ... and then nobody survived to the finish: NO wins, with the market
    // authority emptied (settling needs no SOL).
    env.warp_to(end_ts);
    env.resolve_spectator_market(league, 0);
    let market = env.pm_market(market_of(0));
    assert!(market.resolved);
    assert_eq!(market.winning_side, WINNING_SIDE_NO);
}

#[test]
fn market_collateral_must_match_league_mint() {
    let (mut env, league, _players) = live_league(2);
    let other_mint = CreateMint::new(&mut env.svm, &env.payer)
        .decimals(6)
        .send()
        .unwrap();
    let creator = env.creator.clone();

    // pm-AMM accepts any mint; the program only accepts the league's.
    assert_framework_err(
        env.try_create_spectator_market_with_mint(&creator, league, 0, market_id(0), other_mint),
        ErrorCode::ConstraintAddress,
    );
    assert!(!env.account_exists(&market_of(0)));
    assert_eq!(
        env.league(league).players[0].spectator_market,
        Pubkey::default()
    );

    env.create_spectator_market(league, 0, market_id(0));
    assert_eq!(env.pm_market(market_of(0)).collateral_mint, MUSDC);
}

#[test]
fn resolve_with_wrong_market_account_fails() {
    let (mut env, league, _players) = live_league(4);
    env.create_spectator_market(league, 0, market_id(0));
    env.create_spectator_market(league, 1, market_id(1));
    finish_without_trades(&mut env, league);
    let state = env.league(league);
    assert_eq!(state.status, FINISHED);
    assert_eq!(state.players[0].status, SURVIVOR);
    assert_eq!(state.players[1].status, CUT);

    // Both markets have the same authority and have ended, so pm-AMM would
    // take either one: the program must match the market to the slot.
    assert_anchor_err(
        env.try_resolve_spectator_market_with_market(league, 0, market_of(1)),
        PerpathonError::WrongMarket,
    );
    assert_anchor_err(
        env.try_resolve_spectator_market_with_market(league, 1, market_of(0)),
        PerpathonError::WrongMarket,
    );
    // A slot without a market has nothing to settle.
    assert_anchor_err(
        env.try_resolve_spectator_market_with_market(league, 2, market_of(0)),
        PerpathonError::NotFeatured,
    );
    assert!(!env.pm_market(market_of(0)).resolved);
    assert!(!env.pm_market(market_of(1)).resolved);

    // The right market settles by its own player's fate.
    env.resolve_spectator_market(league, 0);
    env.resolve_spectator_market(league, 1);
    assert_eq!(env.pm_market(market_of(0)).winning_side, WINNING_SIDE_YES);
    assert_eq!(env.pm_market(market_of(1)).winning_side, WINNING_SIDE_NO);
}

#[test]
fn end_ts_too_soon_rejected() {
    let (mut env, league, _players) = live_league(2);
    let creator = env.creator.clone();
    let end_ts = env.league(league).end_ts();

    // 301 s before the projected end is still long enough for pm-AMM ...
    env.warp_to(end_ts - PM_AMM_MIN_DURATION_SECS - 1);
    env.create_spectator_market(league, 0, market_id(0));
    assert_eq!(env.pm_market(market_of(0)).end_ts, end_ts);

    // ... 300 s before it is not: refused with a clear error.
    env.warp_to(end_ts - PM_AMM_MIN_DURATION_SECS);
    assert_eq!(env.league(league).status, LIVE);
    assert_anchor_err(
        env.try_create_spectator_market(&creator, league, 1, market_id(1)),
        PerpathonError::InvalidParams,
    );
    assert!(!env.account_exists(&market_of(1)));
    assert_eq!(
        env.league(league).players[1].spectator_market,
        Pubkey::default()
    );
}

#[test]
fn no_market_on_a_player_who_is_out() {
    let (mut env, league, players) = live_league(4);
    let creator = env.creator.clone();

    // p0 goes 19x long and SOL crashes: liquidated.
    env.trade(&players[0], league, MARKET_SOL, NINETEEN_X_SOL);
    let now = env.now();
    env.set_price(MARKET_SOL, SOL_CRASH_E6, now);
    env.liquidate(league, 0);
    // Nobody else trades: at the first checkpoint the earliest of them (p1)
    // keeps the best equity and p2 and p3 are cut. The league goes on.
    advance_to_checkpoint(&mut env, league, SOL_CRASH_E6);
    env.run_checkpoint(league);
    let state = env.league(league);
    assert_eq!(state.status, LIVE);
    assert_eq!(state.players[0].status, LIQUIDATED);
    assert_eq!(state.players[1].status, ALIVE);
    assert_eq!(state.players[2].status, CUT);

    // A market on a player who is already out would only ever settle NO.
    for slot in [0u8, 2] {
        assert_anchor_err(
            env.try_create_spectator_market(&creator, league, slot, market_id(slot)),
            PerpathonError::NotAlive,
        );
        assert!(!env.account_exists(&market_of(slot)));
        assert_eq!(
            env.league(league).players[usize::from(slot)].spectator_market,
            Pubkey::default()
        );
    }

    // The player still in can be featured.
    env.create_spectator_market(league, 1, market_id(1));
    assert_eq!(env.league(league).players[1].spectator_market, market_of(1));
}

#[test]
fn nobody_resolves_a_spectator_market_directly() {
    let (mut env, league, _players) = live_league(2);
    env.create_spectator_market(league, 0, market_id(0));
    finish_without_trades(&mut env, league);
    assert_eq!(env.league(league).players[0].status, SURVIVOR);
    let end_ts = env.pm_market(market_of(0)).end_ts;
    env.warp_to(end_ts + 1);

    // pm-AMM takes a resolution only from the market's authority, the
    // league's PDA, which signs only in `resolve_spectator_market`. The
    // league creator cannot settle the survivor's market NO, and no other
    // wallet can settle it either.
    let creator = env.creator.clone();
    let stranger = env.new_funded_player(0);
    assert_pm_amm_err(
        env.try_resolve_market_directly(market_id(0), &creator, Side::No),
        PM_AMM_UNAUTHORIZED,
    );
    assert_pm_amm_err(
        env.try_resolve_market_directly(market_id(0), &stranger, Side::Yes),
        PM_AMM_UNAUTHORIZED,
    );
    assert!(!env.pm_market(market_of(0)).resolved);

    // League state decides.
    env.resolve_spectator_market(league, 0);
    assert_eq!(env.pm_market(market_of(0)).winning_side, WINNING_SIDE_YES);
}

/// A live league with a market on slot 0, seeded by a keeper, and a
/// spectator who has bet `BET` on YES: the market authority holds
/// `BET_FEE_HALF` of fees in its mUSDC account. Returns the spectator and
/// that fee account.
fn league_with_swap_fees(players: usize) -> (TestEnv, Pubkey, Vec<Keypair>, Keypair, Pubkey) {
    let (mut env, league, wallets) = live_league(players);
    env.create_spectator_market(league, 0, market_id(0));
    let keeper = env.new_funded_player(FUNDS);
    env.deposit_liquidity(market_id(0), &keeper, LIQUIDITY);
    let spectator = env.new_funded_player(FUNDS);
    env.swap(market_id(0), &spectator, SwapDirection::UsdcToYes, BET, 1);
    let fees = musdc_ata(&market_authority_pda(&league));
    assert_eq!(env.token_balance(fees), BET_FEE_HALF);
    (env, league, wallets, spectator, fees)
}

#[test]
fn creator_sweeps_swap_fees_while_live() {
    let (mut env, league, _players, spectator, fees) = league_with_swap_fees(2);
    let authority = market_authority_pda(&league);
    let creator = env.creator.clone();
    let creator_token = env.create_token_account(&creator);
    let budget = env.lamports(&authority);
    let creator_sol = env.lamports(&creator.pubkey());

    // Fees can be swept at any time, here while the league is live ...
    env.sweep_market_authority(league, Some(fees));
    assert_eq!(env.token_balance(creator_token), BET_FEE_HALF);
    assert_eq!(env.token_balance(fees), 0);
    // ... but the SOL budget stays until the league is over.
    assert_eq!(env.lamports(&authority), budget);
    assert_eq!(env.lamports(&creator.pubkey()), creator_sol);

    // The fee account stays open: new fees accrue and are swept again.
    env.swap(market_id(0), &spectator, SwapDirection::UsdcToYes, BET, 1);
    assert_eq!(env.token_balance(fees), BET_FEE_HALF);
    env.sweep_market_authority(league, Some(fees));
    assert_eq!(env.token_balance(creator_token), 2 * BET_FEE_HALF);
    assert_eq!(env.token_balance(fees), 0);
    assert_eq!(env.lamports(&authority), budget);
}

#[test]
fn only_the_creator_sweeps_and_only_to_the_creator() {
    let (mut env, league, players, spectator, fees) = league_with_swap_fees(2);
    finish_without_trades(&mut env, league);
    let authority = market_authority_pda(&league);
    let budget = env.lamports(&authority);
    let creator = env.creator.clone();
    let creator_token = env.create_token_account(&creator);
    let spectator_token = musdc_ata(&spectator.pubkey());

    // A player of the league, and a wallet with no part in it, each naming
    // their own token account as the recipient.
    let stranger = env.new_funded_player(0);
    for signer in [&players[0], &stranger] {
        assert_anchor_err(
            env.try_sweep_market_authority(signer, league, Some(fees), musdc_ata(&signer.pubkey())),
            PerpathonError::Unauthorized,
        );
    }
    // The creator can neither sweep someone else's token account nor send
    // the fees to one.
    assert_framework_err(
        env.try_sweep_market_authority(&creator, league, Some(spectator_token), creator_token),
        ErrorCode::ConstraintTokenOwner,
    );
    assert_framework_err(
        env.try_sweep_market_authority(&creator, league, Some(fees), spectator_token),
        ErrorCode::ConstraintTokenOwner,
    );

    // Nothing moved.
    assert_eq!(env.token_balance(fees), BET_FEE_HALF);
    assert_eq!(env.token_balance(creator_token), 0);
    assert_eq!(env.lamports(&authority), budget);

    env.sweep_market_authority(league, Some(fees));
    assert_eq!(env.token_balance(creator_token), BET_FEE_HALF);
    assert_eq!(env.lamports(&authority), 0);
}

#[test]
fn sweep_after_finish_returns_the_budget_and_markets_still_resolve() {
    let (mut env, league, _players) = live_league(4);
    env.create_spectator_market(league, 0, market_id(0));
    env.create_spectator_market(league, 1, market_id(1));
    finish_without_trades(&mut env, league);
    assert_eq!(env.league(league).status, FINISHED);

    // The SOL left after paying for the two markets goes to the creator, all
    // of it: the market authority is emptied.
    let authority = market_authority_pda(&league);
    let left = env.lamports(&authority);
    assert!(left > 0);
    let creator = env.creator.clone();
    env.create_token_account(&creator);
    let creator_sol = env.lamports(&creator.pubkey());
    env.sweep_market_authority(league, None);
    assert_eq!(env.lamports(&authority), 0);
    assert!(!env.account_exists(&authority));
    assert_eq!(env.lamports(&creator.pubkey()), creator_sol + left);

    // A second sweep finds nothing to move.
    env.sweep_market_authority(league, None);
    assert_eq!(env.lamports(&creator.pubkey()), creator_sol + left);

    // Settling needs no SOL: the emptied authority still signs.
    let end_ts = env.pm_market(market_of(0)).end_ts;
    env.warp_to(end_ts + 1);
    env.resolve_spectator_market(league, 0);
    env.resolve_spectator_market(league, 1);
    assert_eq!(env.pm_market(market_of(0)).winning_side, WINNING_SIDE_YES);
    assert_eq!(env.pm_market(market_of(1)).winning_side, WINNING_SIDE_NO);
}
