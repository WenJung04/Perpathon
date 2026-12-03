//! Shared LiteSVM harness for the perpathon integration tests.
//!
//! `TestEnv::new()` boots a SVM with perpathon, pm-AMM and Metaplex Token
//! Metadata deployed, the mUSDC mint recreated at its devnet address, and the
//! clock set to a realistic date. Each test file declares `mod common;` and
//! only uses part of this API, hence the `dead_code` allowance. litesvm's
//! failure type is large, hence `result_large_err`.
#![allow(dead_code, clippy::result_large_err)]

use {
    anchor_lang::{
        prelude::{Clock, Pubkey},
        solana_program::{
            instruction::{error::InstructionError, Instruction},
            program_option::COption,
            program_pack::Pack,
            system_program,
        },
        Discriminator, InstructionData, ToAccountMetas,
    },
    anchor_spl::associated_token::{self, get_associated_token_address},
    litesvm::{
        types::{FailedTransactionMetadata, TransactionMetadata},
        LiteSVM,
    },
    litesvm_token::{get_spl_account, spl_token, CreateAssociatedTokenAccount, MintTo},
    perpathon::{
        constants::{LEAGUE_SEED, MARKET_AUTH_SEED},
        errors::PerpathonError,
        pm_amm,
        state::League,
        CreateLeagueParams,
    },
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_sdk::{
        account::Account, native_token::LAMPORTS_PER_SOL, pubkey, transaction::TransactionError,
    },
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
    std::{fmt::Debug, mem::size_of, path::PathBuf, sync::Arc},
};

/// Devnet mUSDC (6 decimals). Recreated locally at the same address.
pub const MUSDC: Pubkey = pubkey!("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
pub const MUSDC_DECIMALS: u8 = 6;
pub const TOKEN_METADATA_ID: Pubkey = pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

/// 4 Dec 2026 00:00:00 UTC. LiteSVM's own default clock is 1970.
pub const START_CLOCK_UNIX_TS: i64 = 1_796_342_400;

/// The league id `default_params` uses; override it to create a second league
/// with the same creator.
pub const DEFAULT_LEAGUE_ID: u64 = 1;

pub struct TestEnv {
    pub svm: LiteSVM,
    /// Pays every transaction fee; always the first signer.
    pub payer: Keypair,
    /// Signs `create_league` and the other creator-only instructions. An
    /// `Arc` so a test can clone the handle while it mutably borrows the env.
    pub creator: Arc<Keypair>,
    /// Mint authority of mUSDC in this SVM.
    pub musdc_authority: Keypair,
}

impl TestEnv {
    pub fn new() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program(
            perpathon::ID,
            include_bytes!(concat!(
                env!("CARGO_TARGET_TMPDIR"),
                "/../deploy/perpathon.so"
            )),
        )
        .unwrap();
        svm.add_program_from_file(pm_amm::ID, fixture("pm_amm.so"))
            .unwrap();
        svm.add_program_from_file(TOKEN_METADATA_ID, fixture("mpl_token_metadata.so"))
            .unwrap();

        // mUSDC at its real devnet address, with a test keypair as mint authority.
        let musdc_authority = Keypair::new();
        let mut mint_data = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint {
            mint_authority: COption::Some(musdc_authority.pubkey()),
            supply: 0,
            decimals: MUSDC_DECIMALS,
            is_initialized: true,
            freeze_authority: COption::None,
        }
        .pack_into_slice(&mut mint_data);
        svm.set_account(
            MUSDC,
            Account {
                lamports: svm.minimum_balance_for_rent_exemption(mint_data.len()),
                data: mint_data,
                owner: spl_token::ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();

        let mut clock = svm.get_sysvar::<Clock>();
        clock.unix_timestamp = START_CLOCK_UNIX_TS;
        svm.set_sysvar(&clock);

        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 100 * LAMPORTS_PER_SOL)
            .unwrap();
        let creator = Keypair::new();
        svm.airdrop(&creator.pubkey(), 100 * LAMPORTS_PER_SOL)
            .unwrap();
        Self {
            svm,
            payer,
            creator: Arc::new(creator),
            musdc_authority,
        }
    }

    /// Unix time of the SVM clock.
    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    pub fn warp_to(&mut self, ts: i64) {
        let mut clock = self.svm.get_sysvar::<Clock>();
        clock.unix_timestamp = ts;
        self.svm.set_sysvar(&clock);
    }

    /// Sends one transaction. `payer` signs implicitly; list every other
    /// required signer in `extra_signers` (never the payer itself).
    pub fn send(
        &mut self,
        ixs: &[Instruction],
        extra_signers: &[&Keypair],
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let blockhash = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(ixs, Some(&self.payer.pubkey()), &blockhash);
        let mut signers: Vec<&Keypair> = vec![&self.payer];
        signers.extend_from_slice(extra_signers);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &signers).unwrap();
        let result = self.svm.send_transaction(tx);
        // A fresh blockhash per transaction, so byte-identical retries (joining
        // twice, starting twice) fail on their own merits instead of being
        // rejected as already processed.
        self.svm.expire_blockhash();
        result
    }

    /// `send`, panicking with the program logs if the transaction fails.
    pub fn send_ok(
        &mut self,
        label: &str,
        ixs: &[Instruction],
        extra_signers: &[&Keypair],
    ) -> TransactionMetadata {
        self.send(ixs, extra_signers)
            .unwrap_or_else(|e| panic!("{label} failed: {:?}\n{}", e.err, e.meta.pretty_logs()))
    }

    /// A wallet holding 1 SOL (for ATA rent) and `musdc` base units of mUSDC in
    /// its associated token account.
    pub fn new_funded_player(&mut self, musdc: u64) -> Keypair {
        let player = Keypair::new();
        self.svm
            .airdrop(&player.pubkey(), LAMPORTS_PER_SOL)
            .unwrap();
        let token = CreateAssociatedTokenAccount::new(&mut self.svm, &player, &MUSDC)
            .send()
            .unwrap();
        if musdc > 0 {
            MintTo::new(&mut self.svm, &self.payer, &MUSDC, &token, musdc)
                .owner(&self.musdc_authority)
                .send()
                .unwrap();
        }
        self.svm.expire_blockhash();
        player
    }

    /// Sprint-style defaults (buy-in 10 mUSDC, 4 checkpoints every 600 s, 25%
    /// cut, 20x, 5% maintenance, 5% creator fee, no SOL budget).
    pub fn default_params(&self, start_ts: i64) -> CreateLeagueParams {
        CreateLeagueParams {
            league_id: DEFAULT_LEAGUE_ID,
            buy_in: 10_000_000,
            start_ts,
            checkpoint_interval: 600,
            num_checkpoints: 4,
            cut_bps: 2_500,
            max_leverage: 20,
            maint_bps: 500,
            creator_fee_bps: 500,
            market_budget_lamports: 0,
        }
    }

    /// Creates a league as `self.creator` and returns its address.
    pub fn create_league(&mut self, params: CreateLeagueParams) -> Pubkey {
        self.try_create_league(params).unwrap_or_else(|e| {
            panic!(
                "create_league failed: {:?}\n{}",
                e.err,
                e.meta.pretty_logs()
            )
        })
    }

    pub fn try_create_league(
        &mut self,
        params: CreateLeagueParams,
    ) -> Result<Pubkey, FailedTransactionMetadata> {
        let creator = Arc::clone(&self.creator);
        let league = league_pda(&creator.pubkey(), params.league_id);
        let ix = Instruction::new_with_bytes(
            perpathon::ID,
            &perpathon::instruction::CreateLeague { params }.data(),
            perpathon::accounts::CreateLeague {
                creator: creator.pubkey(),
                league,
                market_authority: market_authority_pda(&league),
                mint: MUSDC,
                vault: vault_of(&league),
                token_program: spl_token::ID,
                associated_token_program: associated_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[&creator])?;
        Ok(league)
    }

    /// `player` joins `league`, paying the buy-in from their mUSDC ATA.
    pub fn join(&mut self, player: &Keypair, league: Pubkey) -> TransactionMetadata {
        self.try_join(player, league)
            .unwrap_or_else(|e| panic!("join failed: {:?}\n{}", e.err, e.meta.pretty_logs()))
    }

    pub fn try_join(
        &mut self,
        player: &Keypair,
        league: Pubkey,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = Instruction::new_with_bytes(
            perpathon::ID,
            &perpathon::instruction::JoinLeague {}.data(),
            perpathon::accounts::JoinLeague {
                player: player.pubkey(),
                league,
                mint: MUSDC,
                player_token: musdc_ata(&player.pubkey()),
                vault: vault_of(&league),
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[player])
    }

    /// Permissionless: anyone may start a league (the fee payer does here).
    pub fn start_league(&mut self, league: Pubkey) -> TransactionMetadata {
        self.try_start_league(league).unwrap_or_else(|e| {
            panic!("start_league failed: {:?}\n{}", e.err, e.meta.pretty_logs())
        })
    }

    pub fn try_start_league(
        &mut self,
        league: Pubkey,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = Instruction::new_with_bytes(
            perpathon::ID,
            &perpathon::instruction::StartLeague {}.data(),
            perpathon::accounts::StartLeague { league }.to_account_metas(None),
        );
        self.send(&[ix], &[])
    }

    /// Decodes the zero-copy league account (discriminator + bytemuck).
    pub fn league(&self, league: Pubkey) -> League {
        let account = self
            .svm
            .get_account(&league)
            .expect("league account exists");
        assert_eq!(
            &account.data[..8],
            League::DISCRIMINATOR,
            "not a League account"
        );
        bytemuck::pod_read_unaligned(&account.data[8..8 + size_of::<League>()])
    }

    /// Balance of an SPL token account, in base units.
    pub fn token_balance(&self, token_account: Pubkey) -> u64 {
        get_spl_account::<spl_token::state::Account>(&self.svm, &token_account)
            .expect("token account exists")
            .amount
    }
}

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures")
        .join(name)
}

pub fn league_pda(creator: &Pubkey, league_id: u64) -> Pubkey {
    Pubkey::find_program_address(
        &[LEAGUE_SEED, creator.as_ref(), &league_id.to_le_bytes()],
        &perpathon::ID,
    )
    .0
}

pub fn market_authority_pda(league: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[MARKET_AUTH_SEED, league.as_ref()], &perpathon::ID).0
}

/// The league's vault: the associated mUSDC account of the league PDA.
pub fn vault_of(league: &Pubkey) -> Pubkey {
    musdc_ata(league)
}

pub fn musdc_ata(owner: &Pubkey) -> Pubkey {
    get_associated_token_address(owner, &MUSDC)
}

/// Asserts the transaction failed with exactly this perpathon error, so a test
/// proves WHICH check fired and not merely that something failed.
pub fn assert_anchor_err<T: Debug>(
    result: Result<T, FailedTransactionMetadata>,
    expected: PerpathonError,
) {
    let failed = match result {
        Ok(ok) => panic!("expected {expected:?}, but the transaction succeeded: {ok:?}"),
        Err(failed) => failed,
    };
    let code = u32::from(expected);
    match &failed.err {
        TransactionError::InstructionError(_, InstructionError::Custom(actual))
            if *actual == code => {}
        other => panic!(
            "expected {expected:?} (custom error {code}), got {other:?}\n{}",
            failed.meta.pretty_logs()
        ),
    }
}
