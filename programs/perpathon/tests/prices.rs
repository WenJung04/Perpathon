//! Pyth Pro price verification (rulings R30 and R33): the ed25519
//! instruction layout, tampered and untrusted messages, each instruction's
//! freshness and forward-only rules, the Pro fee, and a real Pyth message
//! against the devnet storage.

mod common;

use {
    anchor_lang::{
        error::ErrorCode,
        prelude::Pubkey,
        solana_program::instruction::{error::InstructionError, Instruction},
    },
    common::*,
    perpathon::{
        constants::{MARKET_SOL, PRO_FEED_IDS, PYTH_PRO_STORAGE, PYTH_PRO_TREASURY},
        errors::PerpathonError,
        events::TradeEvent,
        math::normalize_price,
        state::{ALIVE, LIQUIDATED},
    },
    pyth_lazer_solana_contract::{ed25519_program_args, Ed25519SignatureOffsets},
    solana_account::Account,
    solana_compute_budget_interface::ComputeBudgetInstruction,
    solana_keypair::Keypair,
    solana_signer::Signer,
};

const ONE_HOUR: i64 = 3_600;
const US: i64 = 1_000_000;

/// A live league (default params) with alice in slot 0 and bob in slot 1,
/// the clock at its start and fresh default prices.
fn live_league() -> (TestEnv, Pubkey, Keypair, Keypair) {
    let mut env = TestEnv::new();
    let start_ts = env.now() + ONE_HOUR;
    let league = env.create_league(env.default_params(start_ts));
    let alice = env.new_funded_player(100_000_000);
    let bob = env.new_funded_player(100_000_000);
    env.join(&alice, league);
    env.join(&bob, league);
    env.warp_to(start_ts);
    env.start_league(league);
    env.set_default_prices();
    (env, league, alice, bob)
}

/// A real message that Pyth signed (`tests/fixtures/pyth_pro_message.json`)
/// passes the real Pro program against the real devnet storage (its trusted
/// signers kept as they are) and marks a trade at Pyth's own price.
#[test]
fn a_real_pyth_message_verifies_against_the_devnet_storage() {
    let real = real_pro_message();
    let message_secs = real.timestamp_us / US;

    // Pyth's own parse: feeds 6, 1 and 2, exponent -8.
    let ids: Vec<u32> = real.prices.iter().map(|(id, _, _)| *id).collect();
    assert_eq!(ids, PRO_FEED_IDS);
    assert!(real.prices.iter().all(|(_, _, exponent)| *exponent == -8));

    // Its signer is one of the storage's trusted signers, unexpired then.
    let signer = Pubkey::try_from(&real.message[68..100]).unwrap();
    let storage = devnet_pro_storage();
    assert!(
        storage
            .initialized_trusted_signers()
            .iter()
            .any(|trusted| trusted.pubkey == signer && trusted.expires_at > message_secs),
        "{signer} is not a trusted devnet signer"
    );

    // A league live when the message was published.
    let mut env = TestEnv::new();
    let start_ts = message_secs - 60;
    let league = env.create_league(env.default_params(start_ts));
    let alice = env.new_funded_player(100_000_000);
    let bob = env.new_funded_player(100_000_000);
    env.join(&alice, league);
    env.join(&bob, league);
    env.warp_to(start_ts);
    env.start_league(league);
    // The cluster clock, in whole seconds, trails the message by 0.6 s.
    env.warp_to(message_secs);

    let filled = env
        .try_trade_with_message(&alice, league, MARKET_SOL, 2_000_000, real.message.clone())
        .unwrap_or_else(|e| panic!("{:?}\n{}", e.err, e.meta.pretty_logs()));
    let (_, sol_raw, sol_exponent) = real.prices[0];
    let sol_e6 = normalize_price(sol_raw, i32::from(sol_exponent)).unwrap();
    assert_eq!(sol_e6, 67_011_426);
    assert_eq!(emitted::<TradeEvent>(&filled)[0].price, sol_e6);
    assert_eq!(env.league(league).last_price_ts_us, real.timestamp_us);

    // The same message also marks a liquidation check (alice is healthy).
    assert_anchor_err(
        env.try_liquidate_with_message(league, 0, real.message),
        PerpathonError::NotLiquidatable,
    );
}

/// The ed25519 verify instruction must be the one just before the program
/// instruction.
#[test]
fn a_missing_or_misplaced_verify_instruction_is_rejected() {
    let (mut env, league, alice, _bob) = live_league();
    let message = env.price_message();
    let trade = || {
        trade_ix(
            &alice.pubkey(),
            league,
            MARKET_SOL,
            1_000_000,
            message.clone(),
        )
    };
    let compute_budget = || ComputeBudgetInstruction::set_compute_unit_limit(400_000);

    // No ed25519 instruction at all, the trade first in the transaction.
    assert_anchor_err(
        env.send(&[trade()], &[&alice]),
        PerpathonError::InvalidPriceMessage,
    );
    // Another instruction where it should be.
    assert_pro_rejected(
        env.send(&[compute_budget(), trade()], &[&alice]),
        InstructionError::InvalidInstructionData,
        "InvalidEd25519InstructionProgramId",
    );
    // A correct one, but not immediately before the trade.
    let ix = trade();
    let ed25519 = ed25519_ix_for(&ix, &message, 2);
    assert_pro_rejected(
        env.send(&[ed25519, compute_budget(), ix], &[&alice]),
        InstructionError::InvalidInstructionData,
        "InvalidEd25519InstructionProgramId",
    );
    assert_eq!(env.league(league).trade_count, 0);

    // With the verify instruction right before it, after a compute budget
    // instruction, the same trade goes through.
    let ixs = TestEnv::priced_ixs(vec![compute_budget()], trade(), &message);
    env.send(&ixs, &[&alice]).unwrap();
    assert_eq!(env.league(league).trade_count, 1);
}

/// Bytes changed after signing never mark anything: not where the ed25519
/// instruction checks them, and not by having it check a genuine copy while
/// the program is handed other bytes.
#[test]
fn a_tampered_message_is_rejected() {
    let (mut env, league, alice, _bob) = live_league();
    let genuine = env.price_message();
    // SOL's raw price (100 at exponent -8) raised by one unit.
    let tampered = with_sol_price_bumped(&genuine);

    // Verified where it is: the ed25519 program refuses the signature.
    assert_signature_rejected(
        env.try_trade_with_message(&alice, league, MARKET_SOL, 1_000_000, tampered.clone()),
        0,
    );
    // The same signature presented under another key.
    let mut rekeyed = genuine.clone();
    rekeyed[68..100].copy_from_slice(&Keypair::new().pubkey().to_bytes());
    assert_signature_rejected(
        env.try_trade_with_message(&alice, league, MARKET_SOL, 1_000_000, rekeyed),
        0,
    );

    // The genuine message appended after the arguments, where the ed25519
    // instruction verifies it, while `price_message` is the tampered one:
    // Pyth Pro's same-bytes check refuses it.
    let mut ix = trade_ix(&alice.pubkey(), league, MARKET_SOL, 1_000_000, tampered);
    ix.data.extend_from_slice(&genuine);
    let offset = u16::try_from(ix.data.len() - genuine.len()).unwrap();
    let ed25519 = ed25519_ix(&genuine, 1, offset);
    assert_pro_rejected(
        env.send(&[ed25519, ix], &[&alice]),
        InstructionError::InvalidInstructionData,
        "InvalidMessageData",
    );
    assert_eq!(env.league(league).trade_count, 0);

    // The genuine message itself goes through.
    env.try_trade_with_message(&alice, league, MARKET_SOL, 1_000_000, genuine)
        .unwrap();
}

/// Only a key the Pro storage trusts, and only until its expiry, can sign
/// prices.
#[test]
fn an_untrusted_or_expired_signer_is_rejected() {
    let (mut env, league, alice, _bob) = live_league();
    let payload = pro_payload(&env.quote);

    let stranger = Keypair::new();
    assert_pro_rejected(
        env.try_trade_with_message(
            &alice,
            league,
            MARKET_SOL,
            1_000_000,
            sign_pro_message(&stranger, &payload),
        ),
        InstructionError::MissingRequiredSignature,
        "NotTrustedSigner",
    );

    // A second test key that expires now: no longer trusted. One that
    // expires a second later still is.
    let now = env.now();
    let expired = Keypair::new();
    let expiring = Keypair::new();
    env.svm
        .set_account(
            PYTH_PRO_STORAGE,
            pro_storage_trusting(&[(expired.pubkey(), now), (expiring.pubkey(), now + 1)]),
        )
        .unwrap();
    assert_pro_rejected(
        env.try_trade_with_message(
            &alice,
            league,
            MARKET_SOL,
            1_000_000,
            sign_pro_message(&expired, &payload),
        ),
        InstructionError::MissingRequiredSignature,
        "NotTrustedSigner",
    );
    assert_eq!(env.league(league).trade_count, 0);
    env.try_trade_with_message(
        &alice,
        league,
        MARKET_SOL,
        1_000_000,
        sign_pro_message(&expiring, &payload),
    )
    .unwrap();
}

/// A signed payload that is not a Pro payload at all is malformed.
#[test]
fn an_unparseable_payload_is_rejected() {
    let (mut env, league, alice, _bob) = live_league();
    let mut payload = pro_payload(&env.quote);
    // The payload format magic, changed.
    payload[0] ^= 0xff;
    let message = sign_pro_message(&env.price_signer, &payload);
    assert_anchor_err(
        env.try_trade_with_message(&alice, league, MARKET_SOL, 1_000_000, message),
        PerpathonError::InvalidPriceMessage,
    );
    // Cut short after the feed count.
    let payload = pro_payload(&env.quote);
    let message = sign_pro_message(&env.price_signer, &payload[..14]);
    assert_anchor_err(
        env.try_trade_with_message(&alice, league, MARKET_SOL, 1_000_000, message),
        PerpathonError::InvalidPriceMessage,
    );
}

/// The validator clock can trail real time: a price may be up to 5 s ahead
/// of it, no more.
#[test]
fn a_price_at_most_5_s_ahead_of_the_clock_is_accepted() {
    let (mut env, league, alice, _bob) = live_league();
    let now_us = env.now() * US;

    env.set_price_timestamp_us(now_us + 5 * US + 1);
    assert_anchor_err(
        env.try_trade(&alice, league, MARKET_SOL, 1_000_000),
        PerpathonError::StalePrice,
    );
    assert_eq!(env.league(league).last_price_ts_us, 0);

    env.set_price_timestamp_us(now_us + 5 * US);
    env.trade(&alice, league, MARKET_SOL, 1_000_000);
    assert_eq!(env.league(league).last_price_ts_us, now_us + 5 * US);
}

/// A trade may use a price up to 10 s behind the newest one the league has
/// used, since a wallet approval takes time, and no more (R33). The league's
/// newest price only moves forward.
#[test]
fn a_trade_may_use_a_price_up_to_10_s_behind_the_league() {
    let (mut env, league, alice, bob) = live_league();
    let newest = env.now() * US + US;
    env.set_price_timestamp_us(newest);
    env.trade(&alice, league, MARKET_SOL, 1_000_000);
    assert_eq!(env.league(league).last_price_ts_us, newest);

    // 11 s behind it (and exactly 10 s old, so fresh): refused.
    env.set_price_timestamp_us(newest - 11 * US);
    assert_anchor_err(
        env.try_trade(&bob, league, MARKET_SOL, 1_000_000),
        PerpathonError::StalePrice,
    );
    // 9 s behind: accepted, and the newest price stays.
    env.set_price_timestamp_us(newest - 9 * US);
    env.trade(&bob, league, MARKET_SOL, 1_000_000);
    let state = env.league(league);
    assert_eq!(state.trade_count, 2);
    assert_eq!(state.last_price_ts_us, newest);
}

/// A liquidation uses a price at most 5 s old and never behind the newest one
/// the league has used (R33), so nobody liquidates in hindsight.
#[test]
fn a_liquidation_price_is_at_most_5_s_old_and_never_behind_the_league() {
    let (mut env, league, alice, _bob) = live_league();
    let now_us = env.now() * US;

    // Before any price is used: 6 s old is refused; 5 s old passes the price
    // checks (alice is flat, so then `NotLiquidatable`).
    env.set_price_timestamp_us(now_us - 6 * US);
    assert_anchor_err(env.try_liquidate(league, 0), PerpathonError::StalePrice);
    env.set_price_timestamp_us(now_us - 5 * US);
    assert_anchor_err(
        env.try_liquidate(league, 0),
        PerpathonError::NotLiquidatable,
    );

    // Alice goes 19x long at 100 now. At 95.5 she is liquidatable, but not
    // with a price 1 microsecond older than the one her trade used.
    env.set_default_prices();
    env.trade(&alice, league, MARKET_SOL, 1_900_000_000);
    assert_eq!(env.league(league).last_price_ts_us, now_us);
    env.set_price(MARKET_SOL, 95_500_000, env.now());
    env.set_price_timestamp_us(now_us - 1);
    assert_anchor_err(env.try_liquidate(league, 0), PerpathonError::StalePrice);
    assert_eq!(env.league(league).players[0].status, ALIVE);

    // With a price as new as the league's, or newer, she is; it moves the
    // league forward.
    env.set_price_timestamp_us(now_us + US);
    env.liquidate(league, 0);
    let state = env.league(league);
    assert_eq!(state.players[0].status, LIQUIDATED);
    assert_eq!(state.last_price_ts_us, now_us + US);
}

/// A checkpoint is marked at a price from its deadline on, however fresh an
/// earlier one is (R33): the cut uses the price at or after the moment the
/// stage closed.
#[test]
fn a_checkpoint_is_marked_at_a_price_from_its_deadline_on() {
    let (mut env, league, alice, _bob) = live_league();
    env.trade(&alice, league, MARKET_SOL, 1_000_000);

    for checkpoint in 0u8..2 {
        let due = env.league(league).next_checkpoint_ts();
        env.warp_to(due + 3);
        env.set_default_prices();
        // Before the deadline (1 microsecond, then 1 s): refused, nothing
        // changes.
        let before = env.svm.get_account(&league).unwrap().data;
        for early in [due * US - 1, due * US - US] {
            env.set_price_timestamp_us(early);
            let message = env.price_message();
            assert_anchor_err(
                env.try_run_checkpoint_with(league, vec![], message),
                PerpathonError::StalePrice,
            );
        }
        assert!(env.svm.get_account(&league).unwrap().data == before);
        // At the deadline exactly (first checkpoint), 1 s after it (second).
        env.set_price_timestamp_us(due * US + i64::from(checkpoint) * US);
        env.run_checkpoint(league);
        let state = env.league(league);
        assert_eq!(state.checkpoints_done, checkpoint + 1);
        assert_eq!(
            state.last_price_ts_us,
            due * US + i64::from(checkpoint) * US
        );
    }
}

/// A checkpoint price, too, is at most 5 s old and never behind the newest
/// price the league has used (R33).
#[test]
fn a_checkpoint_price_is_at_most_5_s_old_and_never_behind_the_league() {
    let (mut env, league, _alice, bob) = live_league();
    env.trade(&bob, league, MARKET_SOL, 1_900_000_000);
    let due = env.league(league).next_checkpoint_ts();
    env.warp_to(due + 10);
    env.set_default_prices();

    // After the deadline but 6 s old: refused.
    env.set_price_timestamp_us((due + 4) * US);
    let six_s_old = env.price_message();
    assert_anchor_err(
        env.try_run_checkpoint_with(league, vec![], six_s_old),
        PerpathonError::StalePrice,
    );

    // Bob is liquidated at 95.5 with a price 2 s old, which becomes the
    // league's newest. A checkpoint price 1 microsecond behind it (fresh,
    // after the deadline) is refused; one as new passes.
    env.set_price(MARKET_SOL, 95_500_000, due + 8);
    env.liquidate(league, 1);
    assert_eq!(env.league(league).last_price_ts_us, (due + 8) * US);
    env.set_price_timestamp_us((due + 8) * US - 1);
    let behind = env.price_message();
    assert_anchor_err(
        env.try_run_checkpoint_with(league, vec![], behind),
        PerpathonError::StalePrice,
    );
    assert_eq!(env.league(league).checkpoints_done, 0);
    env.set_price_timestamp_us((due + 8) * US);
    env.run_checkpoint(league);
    assert_eq!(env.league(league).checkpoints_done, 1);
}

/// The ed25519 instruction must verify bytes inside this program
/// instruction. Here it verifies a genuine message placed in its own data,
/// at the very offsets where a forgery claiming the same trusted key sits in
/// the trade. Pyth Pro's byte comparison alone (it compares the forgery with
/// itself) would pass it; its instruction-index check refuses it.
#[test]
fn a_verify_instruction_over_another_instructions_bytes_is_rejected() {
    let (mut env, league, alice, _bob) = live_league();
    let genuine = env.price_message();
    let forged = with_sol_price_bumped(&genuine);
    let trade = trade_ix(
        &alice.pubkey(),
        league,
        MARKET_SOL,
        1_000_000,
        forged.clone(),
    );
    let at = u16::try_from(trade.data.len() - forged.len()).unwrap();
    assert_eq!(at, 21);

    // [num_signatures, padding] and one set of offsets, all pointing at
    // instruction 0 (this one), then filler up to byte 21, the genuine
    // message, and padding so that what follows the header is whole sets of
    // 14-byte offsets (Pyth Pro casts it as such).
    let mut data = ed25519_program_args(&[Ed25519SignatureOffsets::new(&genuine, 0, at)]);
    data.resize(usize::from(at), 0xaa);
    data.extend_from_slice(&genuine);
    while (data.len() - 2) % 14 != 0 {
        data.push(0);
    }
    let ed25519 = Instruction {
        program_id: ED25519_PROGRAM_ID,
        accounts: vec![],
        data,
    };
    assert_pro_rejected(
        env.send(&[ed25519, trade], &[&alice]),
        InstructionError::InvalidInstructionData,
        "InvalidInstructionIndex",
    );
    assert_eq!(env.league(league).trade_count, 0);
}

/// Only the real instructions sysvar is accepted: a substitute could
/// describe a transaction that does not exist.
#[test]
fn a_substituted_instructions_sysvar_is_rejected() {
    let (mut env, league, alice, _bob) = live_league();
    let message = env.price_message();
    let mut trade = trade_ix(
        &alice.pubkey(),
        league,
        MARKET_SOL,
        1_000_000,
        message.clone(),
    );
    assert_eq!(trade.accounts[5].pubkey, INSTRUCTIONS_SYSVAR_ID);
    let substitute = Pubkey::new_unique();
    env.svm
        .set_account(
            substitute,
            Account {
                lamports: 1_000_000_000,
                data: vec![0; 256],
                owner: perpathon::ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
    trade.accounts[5].pubkey = substitute;
    assert_framework_err(
        env.send(&TestEnv::priced_ixs(vec![], trade, &message), &[&alice]),
        ErrorCode::ConstraintAddress,
    );
    assert_eq!(env.league(league).trade_count, 0);
}

/// The instruction's signer pays the Pro verification fee (1 lamport, from
/// the storage) to the treasury; the transaction fee payer pays only the
/// transaction fee.
#[test]
fn the_signer_pays_the_pro_fee() {
    let (mut env, league, alice, _bob) = live_league();
    let fee = devnet_pro_storage().single_update_fee_in_lamports;
    assert_eq!(fee, 1);
    let alice_before = env.lamports(&alice.pubkey());
    let treasury_before = env.lamports(&PYTH_PRO_TREASURY);
    env.trade(&alice, league, MARKET_SOL, 1_000_000);
    assert_eq!(env.lamports(&alice.pubkey()), alice_before - fee);
    assert_eq!(env.lamports(&PYTH_PRO_TREASURY), treasury_before + fee);
}

/// The CU the runtime grants an instruction unless the transaction asks for
/// more.
const DEFAULT_CU_LIMIT: u64 = 200_000;

/// `trade` and `liquidate`, Pro verification included, need no compute budget
/// instruction. (`checkpoints.rs` measures `run_checkpoint` with 48 players.)
#[test]
fn price_taking_instructions_fit_the_default_compute_limit() {
    let (mut env, league, alice, _bob) = live_league();
    let opened = env.trade(&alice, league, MARKET_SOL, 1_900_000_000);
    let closed = env.trade(&alice, league, MARKET_SOL, -1_000_000_000);
    env.set_price(MARKET_SOL, 90_000_000, env.now());
    let liquidated = env.liquidate(league, 0);
    println!("trade CU, opening: {}", opened.compute_units_consumed);
    println!("trade CU, reducing: {}", closed.compute_units_consumed);
    println!("liquidate CU: {}", liquidated.compute_units_consumed);
    for meta in [&opened, &closed, &liquidated] {
        assert!(meta.compute_units_consumed < DEFAULT_CU_LIMIT);
    }
}
