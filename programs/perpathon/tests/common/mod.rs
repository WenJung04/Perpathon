//! Shared LiteSVM harness for the perpathon integration tests.
//!
//! `TestEnv::new()` boots a SVM with perpathon, pm-AMM, Metaplex Token
//! Metadata and the Pyth Pro verifier deployed (dumped from devnet), the Pro
//! storage and treasury loaded from devnet dumps, a test key added to the
//! storage's trusted signers, the mUSDC mint recreated at its devnet address,
//! and the clock set to a realistic date. The ed25519 precompile runs as on
//! the cluster. Each test file declares `mod common;` and only uses part of
//! this API, hence the `dead_code` allowance. litesvm's failure type is large,
//! hence `result_large_err`.
#![allow(dead_code, clippy::result_large_err)]

use {
    anchor_lang::{
        prelude::{pubkey, Clock, Pubkey},
        solana_program::{
            instruction::{error::InstructionError, Instruction},
            program_option::COption,
            program_pack::Pack,
            system_program,
        },
        AccountDeserialize, AccountSerialize, AnchorDeserialize, Discriminator, InstructionData,
        ToAccountMetas,
    },
    anchor_spl::associated_token::{self, get_associated_token_address},
    byteorder::LE,
    litesvm::{
        types::{FailedTransactionMetadata, TransactionMetadata},
        LiteSVM,
    },
    litesvm_token::{get_spl_account, spl_token, CreateAssociatedTokenAccount, MintTo},
    perpathon::{
        constants::{
            LEAGUE_SEED, MARKET_AUTH_SEED, NUM_MARKETS, PRO_FEED_IDS, PYTH_PRO_PROGRAM_ID,
            PYTH_PRO_STORAGE, PYTH_PRO_TREASURY,
        },
        errors::PerpathonError,
        pm_amm::{
            self,
            types::{Side, SwapDirection},
        },
        state::League,
        CreateLeagueParams,
    },
    pyth_lazer_protocol::{
        message::SolanaMessage,
        payload::{PayloadData, PayloadFeedData, PayloadPropertyValue},
        time::TimestampUs,
        ChannelId, Price, PriceFeedId,
    },
    pyth_lazer_solana_contract::{
        ed25519_program_args, Ed25519SignatureOffsets, Storage, TrustedSignerInfo,
    },
    solana_account::Account,
    solana_compute_budget_interface::ComputeBudgetInstruction,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
    solana_transaction_error::TransactionError,
    std::{fmt::Debug, mem::size_of, path::PathBuf, str::FromStr, sync::Arc},
};

/// Devnet mUSDC (6 decimals). Recreated locally at the same address.
pub const MUSDC: Pubkey = pubkey!("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
pub const MUSDC_DECIMALS: u8 = 6;
pub const TOKEN_METADATA_ID: Pubkey = pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

const LAMPORTS_PER_SOL: u64 = 1_000_000_000;

/// 4 Dec 2026 00:00:00 UTC. LiteSVM's own default clock is 1970.
pub const START_CLOCK_UNIX_TS: i64 = 1_796_342_400;

/// The league id `default_params` uses; override it to create a second league
/// with the same creator.
pub const DEFAULT_LEAGUE_ID: u64 = 1;

/// The ed25519 signature-verify precompile.
pub const ED25519_PROGRAM_ID: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");
/// The instructions sysvar.
pub const INSTRUCTIONS_SYSVAR_ID: Pubkey = pubkey!("Sysvar1nstructions1111111111111111111111111");

/// `TestEnv::new` starts every market at these prices (SOL, BTC, ETH), in USD.
pub const DEFAULT_PRICES_USD: [i64; NUM_MARKETS] = [100, 100_000, 4_000];

/// Pyth Pro's exponent for the test prices, as on the real feeds; the raw
/// price is `price_e6 * 100`.
const TEST_PRICE_EXPONENT: i16 = -8;
/// The Pro channel of the test messages (`fixed_rate@200ms`, as in the fixture).
const TEST_CHANNEL: u8 = 3;
/// Expiry of the test signer in the test storage: 10 years after the start
/// clock.
pub const TEST_SIGNER_EXPIRES_AT: i64 = START_CLOCK_UNIX_TS + 10 * 365 * 24 * 60 * 60;
const MICROS_PER_SEC: i64 = 1_000_000;

/// What the next signed Pyth Pro price message says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Quote {
    /// SOL, BTC and ETH in USD e6. Zero is sent as an absent price.
    pub prices_e6: [i64; NUM_MARKETS],
    /// The message timestamp, in microseconds.
    pub timestamp_us: i64,
}

/// Compute-unit limit for transactions that run pm-AMM. Measured: creating a
/// spectator market about 150k CU, a swap about 197k (at the edge of the 200k
/// default) and the first `deposit_liquidity` about 630k (over it).
pub const PM_AMM_CU_LIMIT: u32 = 1_400_000;

/// pm-AMM stores `Market.winning_side` as 0 = unresolved, 1 = Yes, 2 = No
/// (pm-AMM `state.rs`), not as the `Side` enum ordinal.
pub const WINNING_SIDE_YES: u8 = 1;
pub const WINNING_SIDE_NO: u8 = 2;

/// pm-AMM error codes (IDL). `pm_amm::error` is compiled out under
/// `idl-build`, which `anchor build` uses to compile test targets.
pub const PM_AMM_MARKET_ALREADY_RESOLVED: u32 = 6000;
pub const PM_AMM_MARKET_NOT_EXPIRED: u32 = 6003;
pub const PM_AMM_UNAUTHORIZED: u32 = 6008;

/// pm-AMM's protocol DAO. `swap` takes a 2% fee on the USDC leg and pays
/// half of it to the DAO's collateral account and half to the market
/// authority's.
pub const PM_AMM_PROTOCOL_DAO: Pubkey = pubkey!("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");

/// The opening YES price of spectator markets in these tests (32%).
pub const SPECTATOR_INITIAL_PRICE_BPS: u16 = 3_200;

/// The accounts of pm-AMM market `market_id`, all derived from its id.
pub struct MarketAccounts {
    pub market: Pubkey,
    pub yes_mint: Pubkey,
    pub no_mint: Pubkey,
    pub vault: Pubkey,
    pub yes_metadata: Pubkey,
    pub no_metadata: Pubkey,
}

impl MarketAccounts {
    pub fn derive(market_id: u64) -> Self {
        let pm = |seeds: &[&[u8]]| Pubkey::find_program_address(seeds, &pm_amm::ID).0;
        let metadata = |mint: &Pubkey| {
            Pubkey::find_program_address(
                &[b"metadata", TOKEN_METADATA_ID.as_ref(), mint.as_ref()],
                &TOKEN_METADATA_ID,
            )
            .0
        };
        let market = pm(&[b"market", &market_id.to_le_bytes()]);
        let yes_mint = pm(&[b"yes_mint", market.as_ref()]);
        let no_mint = pm(&[b"no_mint", market.as_ref()]);
        Self {
            market,
            yes_mint,
            no_mint,
            vault: pm(&[b"vault", market.as_ref()]),
            yes_metadata: metadata(&yes_mint),
            no_metadata: metadata(&no_mint),
        }
    }
}

pub struct TestEnv {
    pub svm: LiteSVM,
    /// Pays every transaction fee; always the first signer.
    pub payer: Keypair,
    /// Signs `create_league` and the other creator-only instructions. An
    /// `Arc` so a test can clone the handle while it mutably borrows the env.
    pub creator: Arc<Keypair>,
    /// Mint authority of mUSDC in this SVM.
    pub musdc_authority: Keypair,
    /// The ed25519 key the test Pro storage trusts: it signs every price
    /// message the helpers send.
    pub price_signer: Keypair,
    /// What the next price message says: `set_price` and `set_default_prices`
    /// change it, and `trade`, `liquidate` and `run_checkpoint` sign it.
    pub quote: Quote,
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
        svm.add_program_from_file(PYTH_PRO_PROGRAM_ID, fixture("pyth_pro.so"))
            .unwrap();
        // The devnet storage (its real trusted signers kept) plus the test
        // signer, and the treasury it names.
        let price_signer = Keypair::new();
        svm.set_account(
            PYTH_PRO_STORAGE,
            pro_storage_trusting(&[(price_signer.pubkey(), TEST_SIGNER_EXPIRES_AT)]),
        )
        .unwrap();
        svm.set_account(PYTH_PRO_TREASURY, account_fixture("pyth_pro_treasury.json"))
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
        let mut env = Self {
            svm,
            payer,
            creator: Arc::new(creator),
            musdc_authority,
            price_signer,
            quote: Quote {
                prices_e6: [0; NUM_MARKETS],
                timestamp_us: 0,
            },
        };
        env.set_default_prices();
        env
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

    /// Pyth Pro publishes `market` at `price_e6` (USD x 1e6) as of
    /// `publish_ts`: the next price message carries it. One message carries
    /// all three markets and one timestamp, so this also re-dates the other
    /// two markets' prices to `publish_ts`.
    pub fn set_price(&mut self, market: u8, price_e6: i64, publish_ts: i64) {
        self.quote.prices_e6[usize::from(market)] = price_e6;
        self.quote.timestamp_us = publish_ts * MICROS_PER_SEC;
    }

    /// Re-dates the next price message to `timestamp_us` (microseconds).
    pub fn set_price_timestamp_us(&mut self, timestamp_us: i64) {
        self.quote.timestamp_us = timestamp_us;
    }

    /// Resets all three markets to `DEFAULT_PRICES_USD`, published now.
    pub fn set_default_prices(&mut self) {
        let now = self.now();
        for (market, usd) in (0u8..).zip(DEFAULT_PRICES_USD) {
            self.set_price(market, usd * 1_000_000, now);
        }
    }

    /// The next price message: `self.quote`, signed by the trusted test key.
    pub fn price_message(&self) -> Vec<u8> {
        sign_pro_message(&self.price_signer, &pro_payload(&self.quote))
    }

    /// `prefix`, then the ed25519 verification of `message` inside
    /// `program_ix`, then `program_ix`: the layout the program expects (the
    /// verify instruction immediately before it).
    pub fn priced_ixs(
        prefix: Vec<Instruction>,
        program_ix: Instruction,
        message: &[u8],
    ) -> Vec<Instruction> {
        let index = u16::try_from(prefix.len() + 1).unwrap();
        let mut ixs = prefix;
        ixs.push(ed25519_ix_for(&program_ix, message, index));
        ixs.push(program_ix);
        ixs
    }

    /// `player` trades `size_delta` (base asset, e6, signed) of `market` at
    /// the current quote.
    pub fn trade(
        &mut self,
        player: &Keypair,
        league: Pubkey,
        market: u8,
        size_delta: i64,
    ) -> TransactionMetadata {
        self.try_trade(player, league, market, size_delta)
            .unwrap_or_else(|e| panic!("trade failed: {:?}\n{}", e.err, e.meta.pretty_logs()))
    }

    pub fn try_trade(
        &mut self,
        player: &Keypair,
        league: Pubkey,
        market: u8,
        size_delta: i64,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let message = self.price_message();
        self.try_trade_with_message(player, league, market, size_delta, message)
    }

    /// `try_trade` with an explicit price message, verified by a well-formed
    /// ed25519 instruction just before the trade.
    pub fn try_trade_with_message(
        &mut self,
        player: &Keypair,
        league: Pubkey,
        market: u8,
        size_delta: i64,
        message: Vec<u8>,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = trade_ix(
            &player.pubkey(),
            league,
            market,
            size_delta,
            message.clone(),
        );
        self.send(&Self::priced_ixs(vec![], ix, &message), &[player])
    }

    /// Permissionless: the fee payer cranks the liquidation of league slot
    /// `slot` at the current quote.
    pub fn liquidate(&mut self, league: Pubkey, slot: u8) -> TransactionMetadata {
        self.try_liquidate(league, slot)
            .unwrap_or_else(|e| panic!("liquidate failed: {:?}\n{}", e.err, e.meta.pretty_logs()))
    }

    pub fn try_liquidate(
        &mut self,
        league: Pubkey,
        slot: u8,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let message = self.price_message();
        self.try_liquidate_with_message(league, slot, message)
    }

    /// `try_liquidate` with an explicit price message.
    pub fn try_liquidate_with_message(
        &mut self,
        league: Pubkey,
        slot: u8,
        message: Vec<u8>,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = liquidate_ix(&self.payer.pubkey(), league, slot, message.clone());
        self.send(&Self::priced_ixs(vec![], ix, &message), &[])
    }

    /// Permissionless: the fee payer cranks the next checkpoint at the
    /// current quote.
    pub fn run_checkpoint(&mut self, league: Pubkey) -> TransactionMetadata {
        self.try_run_checkpoint(league).unwrap_or_else(|e| {
            panic!(
                "run_checkpoint failed: {:?}\n{}",
                e.err,
                e.meta.pretty_logs()
            )
        })
    }

    pub fn try_run_checkpoint(
        &mut self,
        league: Pubkey,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let message = self.price_message();
        self.try_run_checkpoint_with(league, vec![], message)
    }

    /// `try_run_checkpoint` with an explicit price message, after the
    /// `prefix` instructions (e.g. a compute budget instruction).
    pub fn try_run_checkpoint_with(
        &mut self,
        league: Pubkey,
        prefix: Vec<Instruction>,
        message: Vec<u8>,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = run_checkpoint_ix(&self.payer.pubkey(), league, message.clone());
        self.send(&Self::priced_ixs(prefix, ix, &message), &[])
    }

    /// `player` takes their payout (or refund) into their mUSDC ATA.
    pub fn claim(&mut self, player: &Keypair, league: Pubkey) -> TransactionMetadata {
        self.try_claim(player, league)
            .unwrap_or_else(|e| panic!("claim failed: {:?}\n{}", e.err, e.meta.pretty_logs()))
    }

    pub fn try_claim(
        &mut self,
        player: &Keypair,
        league: Pubkey,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        self.try_claim_with_token_accounts(
            player,
            league,
            vault_of(&league),
            musdc_ata(&player.pubkey()),
        )
    }

    /// `try_claim` with explicit `vault` and `player_token` accounts, to test
    /// that the program refuses the wrong ones.
    pub fn try_claim_with_token_accounts(
        &mut self,
        player: &Keypair,
        league: Pubkey,
        vault: Pubkey,
        player_token: Pubkey,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = Instruction::new_with_bytes(
            perpathon::ID,
            &perpathon::instruction::Claim {}.data(),
            perpathon::accounts::Claim {
                player: player.pubkey(),
                league,
                mint: MUSDC,
                vault,
                player_token,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[player])
    }

    /// `creator` (any signer, to test the creator check) takes the creator
    /// fee into their mUSDC ATA.
    pub fn claim_creator_fee(&mut self, creator: &Keypair, league: Pubkey) -> TransactionMetadata {
        self.try_claim_creator_fee(creator, league)
            .unwrap_or_else(|e| {
                panic!(
                    "claim_creator_fee failed: {:?}\n{}",
                    e.err,
                    e.meta.pretty_logs()
                )
            })
    }

    pub fn try_claim_creator_fee(
        &mut self,
        creator: &Keypair,
        league: Pubkey,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        self.try_claim_creator_fee_with_token_accounts(
            creator,
            league,
            vault_of(&league),
            musdc_ata(&creator.pubkey()),
        )
    }

    /// `try_claim_creator_fee` with explicit `vault` and `creator_token`
    /// accounts, to test that the program refuses the wrong ones.
    pub fn try_claim_creator_fee_with_token_accounts(
        &mut self,
        creator: &Keypair,
        league: Pubkey,
        vault: Pubkey,
        creator_token: Pubkey,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = Instruction::new_with_bytes(
            perpathon::ID,
            &perpathon::instruction::ClaimCreatorFee {}.data(),
            perpathon::accounts::ClaimCreatorFee {
                creator: creator.pubkey(),
                league,
                mint: MUSDC,
                vault,
                creator_token,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[creator])
    }

    /// Creates `owner`'s (empty) mUSDC ATA; `owner` pays the rent. For wallets
    /// that `new_funded_player` did not make, such as the league creator.
    pub fn create_token_account(&mut self, owner: &Keypair) -> Pubkey {
        let token = CreateAssociatedTokenAccount::new(&mut self.svm, owner, &MUSDC)
            .send()
            .unwrap();
        self.svm.expire_blockhash();
        token
    }

    /// `self.creator` creates the spectator market of league slot `slot` as
    /// pm-AMM market `market_id`.
    pub fn create_spectator_market(
        &mut self,
        league: Pubkey,
        slot: u8,
        market_id: u64,
    ) -> TransactionMetadata {
        let creator = Arc::clone(&self.creator);
        self.try_create_spectator_market(&creator, league, slot, market_id)
            .unwrap_or_else(|e| {
                panic!(
                    "create_spectator_market failed: {:?}\n{}",
                    e.err,
                    e.meta.pretty_logs()
                )
            })
    }

    /// `creator` (any signer, to test the creator check) creates a spectator
    /// market collateralised in mUSDC.
    pub fn try_create_spectator_market(
        &mut self,
        creator: &Keypair,
        league: Pubkey,
        slot: u8,
        market_id: u64,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        self.try_create_spectator_market_with_mint(creator, league, slot, market_id, MUSDC)
    }

    /// `try_create_spectator_market` with an explicit pm-AMM collateral mint,
    /// to test that the program refuses one that is not the league's.
    pub fn try_create_spectator_market_with_mint(
        &mut self,
        creator: &Keypair,
        league: Pubkey,
        slot: u8,
        market_id: u64,
        collateral_mint: Pubkey,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let m = MarketAccounts::derive(market_id);
        let ix = Instruction::new_with_bytes(
            perpathon::ID,
            &perpathon::instruction::CreateSpectatorMarket {
                slot,
                market_id,
                initial_price_bps: SPECTATOR_INITIAL_PRICE_BPS,
            }
            .data(),
            perpathon::accounts::CreateSpectatorMarket {
                creator: creator.pubkey(),
                league,
                market_authority: market_authority_pda(&league),
                market: m.market,
                collateral_mint,
                yes_mint: m.yes_mint,
                no_mint: m.no_mint,
                pm_vault: m.vault,
                yes_metadata: m.yes_metadata,
                no_metadata: m.no_metadata,
                token_metadata_program: TOKEN_METADATA_ID,
                system_program: system_program::ID,
                token_program: spl_token::ID,
                rent: pubkey!("SysvarRent111111111111111111111111111111111"),
                pm_amm_program: pm_amm::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[pm_amm_cu_limit(), ix], &[creator])
    }

    /// Permissionless: the fee payer settles the spectator market of `slot`.
    pub fn resolve_spectator_market(&mut self, league: Pubkey, slot: u8) -> TransactionMetadata {
        self.try_resolve_spectator_market(league, slot)
            .unwrap_or_else(|e| {
                panic!(
                    "resolve_spectator_market failed: {:?}\n{}",
                    e.err,
                    e.meta.pretty_logs()
                )
            })
    }

    /// Passes the market stored in the slot.
    pub fn try_resolve_spectator_market(
        &mut self,
        league: Pubkey,
        slot: u8,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let market = self.league(league).players[usize::from(slot)].spectator_market;
        self.try_resolve_spectator_market_with_market(league, slot, market)
    }

    /// `try_resolve_spectator_market` with an explicit pm-AMM market, to test
    /// that the program refuses one that is not the slot's.
    pub fn try_resolve_spectator_market_with_market(
        &mut self,
        league: Pubkey,
        slot: u8,
        market: Pubkey,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = Instruction::new_with_bytes(
            perpathon::ID,
            &perpathon::instruction::ResolveSpectatorMarket { slot }.data(),
            perpathon::accounts::ResolveSpectatorMarket {
                cranker: self.payer.pubkey(),
                league,
                market_authority: market_authority_pda(&league),
                market,
                pm_amm_program: pm_amm::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[])
    }

    /// `signer` calls pm-AMM's `resolve_market` on market `market_id` directly,
    /// bypassing the program.
    pub fn try_resolve_market_directly(
        &mut self,
        market_id: u64,
        signer: &Keypair,
        winning_side: Side,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = Instruction::new_with_bytes(
            pm_amm::ID,
            &pm_amm::client::args::ResolveMarket { winning_side }.data(),
            pm_amm::client::accounts::ResolveMarket {
                signer: signer.pubkey(),
                market: MarketAccounts::derive(market_id).market,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[signer])
    }

    /// `self.creator` sweeps the league's market authority into its own
    /// wallet and mUSDC ATA (which must exist): the fees held in `source`, if
    /// given, and the SOL once the league is over.
    pub fn sweep_market_authority(
        &mut self,
        league: Pubkey,
        source: Option<Pubkey>,
    ) -> TransactionMetadata {
        let creator = Arc::clone(&self.creator);
        let creator_token = musdc_ata(&creator.pubkey());
        self.try_sweep_market_authority(&creator, league, source, creator_token)
            .unwrap_or_else(|e| {
                panic!(
                    "sweep_market_authority failed: {:?}\n{}",
                    e.err,
                    e.meta.pretty_logs()
                )
            })
    }

    /// `creator` (any signer, to test the creator check) sweeps with explicit
    /// `source` and `creator_token` accounts.
    pub fn try_sweep_market_authority(
        &mut self,
        creator: &Keypair,
        league: Pubkey,
        source: Option<Pubkey>,
        creator_token: Pubkey,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = Instruction::new_with_bytes(
            perpathon::ID,
            &perpathon::instruction::SweepMarketAuthority {}.data(),
            perpathon::accounts::SweepMarketAuthority {
                creator: creator.pubkey(),
                league,
                market_authority: market_authority_pda(&league),
                mint: MUSDC,
                source,
                creator_token,
                token_program: spl_token::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[creator])
    }

    /// `lp` deposits `amount` mUSDC from its token account into pm-AMM market
    /// `market_id` as liquidity, straight to pm-AMM.
    pub fn deposit_liquidity(
        &mut self,
        market_id: u64,
        lp: &Keypair,
        amount: u64,
    ) -> TransactionMetadata {
        let m = MarketAccounts::derive(market_id);
        let lp_position = Pubkey::find_program_address(
            &[b"lp", m.market.as_ref(), lp.pubkey().as_ref()],
            &pm_amm::ID,
        )
        .0;
        let ix = Instruction::new_with_bytes(
            pm_amm::ID,
            &pm_amm::client::args::DepositLiquidity { amount }.data(),
            pm_amm::client::accounts::DepositLiquidity {
                signer: lp.pubkey(),
                market: m.market,
                collateral_mint: MUSDC,
                vault: m.vault,
                user_collateral: musdc_ata(&lp.pubkey()),
                lp_position,
                system_program: system_program::ID,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        );
        self.send_ok("deposit_liquidity", &[pm_amm_cu_limit(), ix], &[lp])
    }

    /// `trader` swaps `amount_in` on pm-AMM market `market_id`, straight to
    /// pm-AMM, from and to its associated token accounts (created here if
    /// missing). The fee accounts pm-AMM pays, the DAO's and the market
    /// authority's mUSDC accounts, are created here too if missing.
    pub fn swap(
        &mut self,
        market_id: u64,
        trader: &Keypair,
        direction: SwapDirection,
        amount_in: u64,
        min_output: u64,
    ) -> TransactionMetadata {
        let m = MarketAccounts::derive(market_id);
        let authority = self.pm_market(m.market).authority;
        let user_yes = self.ensure_token_account(&trader.pubkey(), &m.yes_mint);
        let user_no = self.ensure_token_account(&trader.pubkey(), &m.no_mint);
        let dao_usdc = self.ensure_token_account(&PM_AMM_PROTOCOL_DAO, &MUSDC);
        let creator_usdc = self.ensure_token_account(&authority, &MUSDC);
        let ix = Instruction::new_with_bytes(
            pm_amm::ID,
            &pm_amm::client::args::Swap {
                direction,
                amount_in,
                min_output,
            }
            .data(),
            pm_amm::client::accounts::Swap {
                signer: trader.pubkey(),
                market: m.market,
                collateral_mint: MUSDC,
                yes_mint: m.yes_mint,
                no_mint: m.no_mint,
                vault: m.vault,
                user_collateral: musdc_ata(&trader.pubkey()),
                user_yes,
                user_no,
                dao_usdc,
                creator_usdc: Some(creator_usdc),
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        );
        self.send_ok("swap", &[pm_amm_cu_limit(), ix], &[trader])
    }

    /// `holder` settles its whole YES and NO balances of resolved pm-AMM
    /// market `market_id`: 1 mUSDC per winning token. pm-AMM ignores the
    /// `amount` argument, burns both sides and closes the emptied accounts.
    pub fn claim_winnings(&mut self, market_id: u64, holder: &Keypair) -> TransactionMetadata {
        let m = MarketAccounts::derive(market_id);
        let ix = Instruction::new_with_bytes(
            pm_amm::ID,
            &pm_amm::client::args::ClaimWinnings { amount: 0 }.data(),
            pm_amm::client::accounts::ClaimWinnings {
                signer: holder.pubkey(),
                market: m.market,
                collateral_mint: MUSDC,
                yes_mint: m.yes_mint,
                no_mint: m.no_mint,
                vault: m.vault,
                user_yes: get_associated_token_address(&holder.pubkey(), &m.yes_mint),
                user_no: get_associated_token_address(&holder.pubkey(), &m.no_mint),
                user_collateral: musdc_ata(&holder.pubkey()),
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        );
        self.send_ok("claim_winnings", &[ix], &[holder])
    }

    /// Decodes the pm-AMM market account at `market`.
    pub fn pm_market(&self, market: Pubkey) -> pm_amm::accounts::Market {
        let account = self
            .svm
            .get_account(&market)
            .expect("pm-AMM market account exists");
        pm_amm::accounts::Market::try_deserialize(&mut account.data.as_slice())
            .expect("a pm-AMM Market account")
    }

    /// `owner`'s associated token account for `mint`, created (the fee payer
    /// pays the rent) if missing. `owner` may be a PDA.
    pub fn ensure_token_account(&mut self, owner: &Pubkey, mint: &Pubkey) -> Pubkey {
        let address = get_associated_token_address(owner, mint);
        if !self.account_exists(&address) {
            CreateAssociatedTokenAccount::new(&mut self.svm, &self.payer, mint)
                .owner(owner)
                .send()
                .unwrap();
            self.svm.expire_blockhash();
        }
        address
    }

    /// Whether `address` holds an account (closed accounts have no lamports).
    pub fn account_exists(&self, address: &Pubkey) -> bool {
        self.svm
            .get_account(address)
            .is_some_and(|account| account.lamports > 0)
    }

    /// SOL balance of `address`, in lamports (0 if there is no account).
    pub fn lamports(&self, address: &Pubkey) -> u64 {
        self.svm.get_balance(address).unwrap_or(0)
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

pub fn fixture(name: &str) -> PathBuf {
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

/// A compute budget instruction raising the limit to `PM_AMM_CU_LIMIT`.
pub fn pm_amm_cu_limit() -> Instruction {
    ComputeBudgetInstruction::set_compute_unit_limit(PM_AMM_CU_LIMIT)
}

/// The league's vault: the associated mUSDC account of the league PDA.
pub fn vault_of(league: &Pubkey) -> Pubkey {
    musdc_ata(league)
}

pub fn musdc_ata(owner: &Pubkey) -> Pubkey {
    get_associated_token_address(owner, &MUSDC)
}

/// The Pyth Pro accounts of `trade`, `liquidate` and `run_checkpoint`, in
/// their order: program, storage, treasury, instructions sysvar, system
/// program.
pub const PRO_ACCOUNTS: [Pubkey; 5] = [
    PYTH_PRO_PROGRAM_ID,
    PYTH_PRO_STORAGE,
    PYTH_PRO_TREASURY,
    INSTRUCTIONS_SYSVAR_ID,
    system_program::ID,
];

/// The `trade` instruction (no ed25519 instruction: see `TestEnv::priced_ixs`).
pub fn trade_ix(
    player: &Pubkey,
    league: Pubkey,
    market: u8,
    size_delta: i64,
    price_message: Vec<u8>,
) -> Instruction {
    let [pyth_pro_program, pyth_pro_storage, pyth_pro_treasury, instructions_sysvar, system_program] =
        PRO_ACCOUNTS;
    Instruction::new_with_bytes(
        perpathon::ID,
        &perpathon::instruction::Trade {
            market_index: market,
            size_delta,
            price_message,
        }
        .data(),
        perpathon::accounts::Trade {
            player: *player,
            league,
            pyth_pro_program,
            pyth_pro_storage,
            pyth_pro_treasury,
            instructions_sysvar,
            system_program,
        }
        .to_account_metas(None),
    )
}

/// The `liquidate` instruction, cranked by `cranker`.
pub fn liquidate_ix(
    cranker: &Pubkey,
    league: Pubkey,
    slot: u8,
    price_message: Vec<u8>,
) -> Instruction {
    let [pyth_pro_program, pyth_pro_storage, pyth_pro_treasury, instructions_sysvar, system_program] =
        PRO_ACCOUNTS;
    Instruction::new_with_bytes(
        perpathon::ID,
        &perpathon::instruction::Liquidate {
            slot,
            price_message,
        }
        .data(),
        perpathon::accounts::Liquidate {
            cranker: *cranker,
            league,
            pyth_pro_program,
            pyth_pro_storage,
            pyth_pro_treasury,
            instructions_sysvar,
            system_program,
        }
        .to_account_metas(None),
    )
}

/// The `run_checkpoint` instruction, cranked by `cranker`.
pub fn run_checkpoint_ix(cranker: &Pubkey, league: Pubkey, price_message: Vec<u8>) -> Instruction {
    let [pyth_pro_program, pyth_pro_storage, pyth_pro_treasury, instructions_sysvar, system_program] =
        PRO_ACCOUNTS;
    Instruction::new_with_bytes(
        perpathon::ID,
        &perpathon::instruction::RunCheckpoint { price_message }.data(),
        perpathon::accounts::RunCheckpoint {
            cranker: *cranker,
            league,
            pyth_pro_program,
            pyth_pro_storage,
            pyth_pro_treasury,
            instructions_sysvar,
            system_program,
        }
        .to_account_metas(None),
    )
}

/// The ed25519 program instruction verifying the Pro `message` that starts
/// `message_offset` bytes into the data of transaction instruction
/// `instruction_index` (signature, public key and payload all point there),
/// built with the Pro crate's own helpers.
pub fn ed25519_ix(message: &[u8], instruction_index: u16, message_offset: u16) -> Instruction {
    Instruction {
        program_id: ED25519_PROGRAM_ID,
        accounts: vec![],
        data: ed25519_program_args(&[Ed25519SignatureOffsets::new(
            message,
            instruction_index,
            message_offset,
        )]),
    }
}

/// `ed25519_ix` for `message` as the last bytes of `program_ix`'s data (where
/// a trailing `price_message: Vec<u8>` argument puts it), with `program_ix`
/// at transaction index `instruction_index`.
pub fn ed25519_ix_for(
    program_ix: &Instruction,
    message: &[u8],
    instruction_index: u16,
) -> Instruction {
    assert!(
        program_ix.data.ends_with(message),
        "the message is not at the end of the instruction data"
    );
    let offset = u16::try_from(program_ix.data.len() - message.len()).unwrap();
    ed25519_ix(message, instruction_index, offset)
}

/// The Pro feed of `market` at `price_e6` (raw price `price_e6 * 100`,
/// exponent -8; 0 is sent as an absent price), with properties price then
/// exponent, as `/v1/latest_price` returns them.
pub fn pro_feed(feed_id: u32, price_e6: i64) -> PayloadFeedData {
    PayloadFeedData {
        feed_id: PriceFeedId(feed_id),
        properties: vec![
            PayloadPropertyValue::Price(Price::from_mantissa(price_e6 * 100).ok()),
            PayloadPropertyValue::Exponent(TEST_PRICE_EXPONENT),
        ],
    }
}

/// The payload of `quote`: feeds 6, 1 and 2 (SOL, BTC, ETH).
pub fn pro_payload(quote: &Quote) -> Vec<u8> {
    let feeds = PRO_FEED_IDS
        .iter()
        .zip(quote.prices_e6)
        .map(|(id, price_e6)| pro_feed(*id, price_e6))
        .collect();
    pro_payload_with_feeds(feeds, quote.timestamp_us)
}

/// A payload carrying exactly `feeds`, timestamped `timestamp_us`, serialised
/// little-endian by the Pro protocol crate.
pub fn pro_payload_with_feeds(feeds: Vec<PayloadFeedData>, timestamp_us: i64) -> Vec<u8> {
    let payload = PayloadData {
        timestamp_us: TimestampUs::from_micros(u64::try_from(timestamp_us).unwrap()),
        channel_id: ChannelId(TEST_CHANNEL),
        feeds,
    };
    let mut bytes = Vec::new();
    payload.serialize::<LE>(&mut bytes).unwrap();
    bytes
}

/// A Pro message in the `solana` format: `payload` signed by `signer`.
pub fn sign_pro_message(signer: &Keypair, payload: &[u8]) -> Vec<u8> {
    let signature = signer.sign_message(payload);
    let mut message = Vec::new();
    SolanaMessage {
        payload: payload.to_vec(),
        signature: signature.as_ref().try_into().unwrap(),
        public_key: signer.pubkey().to_bytes(),
    }
    .serialize(&mut message)
    .unwrap();
    message
}

/// Bytes of a `solana`-format message before the payload: magic (4),
/// signature (64), public key (32) and payload size (2).
pub const PRO_MESSAGE_HEADER_LEN: usize = 4 + 64 + 32 + 2;

/// `message` (signed at SOL 100) with SOL's raw price raised by one unit in
/// the payload, everything else, signature and signer key included, kept:
/// a forgery claiming the trusted signer.
pub fn with_sol_price_bumped(message: &[u8]) -> Vec<u8> {
    let mut forged = message.to_vec();
    let sol_price_at = PRO_MESSAGE_HEADER_LEN
        + forged[PRO_MESSAGE_HEADER_LEN..]
            .windows(8)
            .position(|bytes| bytes == (100_000_000i64 * 100).to_le_bytes())
            .expect("SOL's raw price (100 at exponent -8) is in the payload");
    forged[sol_price_at] += 1;
    forged
}

/// A real Pyth Pro message (`tests/fixtures/pyth_pro_message.json`, fetched
/// from `/v1/latest_price` on devnet's Pro key): its `solana` bytes, its
/// timestamp in microseconds, and Pyth's own parse of its prices as `(feed
/// id, raw price, exponent)`.
pub struct RealProMessage {
    pub message: Vec<u8>,
    pub timestamp_us: i64,
    pub prices: Vec<(u32, i64, i16)>,
}

pub fn real_pro_message() -> RealProMessage {
    let json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(fixture("pyth_pro_message.json")).unwrap())
            .unwrap();
    let text = |value: &serde_json::Value| value.as_str().unwrap().to_owned();
    assert_eq!(text(&json["solana"]["encoding"]), "hex");
    RealProMessage {
        message: hex::decode(text(&json["solana"]["data"])).unwrap(),
        timestamp_us: text(&json["parsed"]["timestampUs"]).parse().unwrap(),
        prices: json["parsed"]["priceFeeds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|feed| {
                (
                    u32::try_from(feed["priceFeedId"].as_u64().unwrap()).unwrap(),
                    text(&feed["price"]).parse().unwrap(),
                    i16::try_from(feed["exponent"].as_i64().unwrap()).unwrap(),
                )
            })
            .collect(),
    }
}

/// An account dumped with `solana account <address> --output json`.
pub fn account_fixture(name: &str) -> Account {
    let json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(fixture(name)).unwrap()).unwrap();
    let account = &json["account"];
    assert_eq!(account["data"][1].as_str(), Some("base64"));
    Account {
        lamports: account["lamports"].as_u64().unwrap(),
        data: decode_base64(account["data"][0].as_str().unwrap()),
        owner: Pubkey::from_str(account["owner"].as_str().unwrap()).unwrap(),
        executable: account["executable"].as_bool().unwrap(),
        rent_epoch: 0,
    }
}

/// The devnet Pro storage, decoded with the Pro crate's `Storage`.
pub fn devnet_pro_storage() -> Storage {
    let account = account_fixture("pyth_pro_storage.json");
    assert_eq!(account.owner, PYTH_PRO_PROGRAM_ID);
    Storage::try_deserialize(&mut account.data.as_slice()).unwrap()
}

/// The devnet Pro storage account with `signers` (key, expiry) appended to
/// its trusted signers, re-serialised with the Pro crate's `Storage`.
pub fn pro_storage_trusting(signers: &[(Pubkey, i64)]) -> Account {
    let mut account = account_fixture("pyth_pro_storage.json");
    let mut storage = devnet_pro_storage();
    for (pubkey, expires_at) in signers {
        let next = usize::from(storage.num_trusted_signers);
        storage.trusted_signers[next] = TrustedSignerInfo {
            pubkey: *pubkey,
            expires_at: *expires_at,
        };
        storage.num_trusted_signers += 1;
    }
    let mut data = Vec::with_capacity(account.data.len());
    storage.try_serialize(&mut data).unwrap();
    assert_eq!(data.len(), account.data.len());
    account.data = data;
    account
}

/// The `E` events a transaction emitted, in order. `emit!` logs each one as
/// `Program data: <base64>` of its discriminator and Borsh data.
pub fn emitted<E: AnchorDeserialize + Discriminator>(meta: &TransactionMetadata) -> Vec<E> {
    meta.logs
        .iter()
        .filter_map(|line| line.strip_prefix("Program data: "))
        .map(decode_base64)
        .filter_map(|data| {
            data.strip_prefix(E::DISCRIMINATOR)
                .map(|mut body| E::deserialize(&mut body).expect("event data decodes"))
        })
        .collect()
}

/// Standard base64 (padding optional), as in `Program data:` logs.
fn decode_base64(text: &str) -> Vec<u8> {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut buffer, mut bits) = (0u32, 0u32);
    for byte in text.bytes().filter(|byte| *byte != b'=') {
        let digit = ALPHABET
            .iter()
            .position(|c| *c == byte)
            .expect("a base64 digit");
        buffer = (buffer << 6) | u32::try_from(digit).unwrap();
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(u8::try_from(buffer >> bits).unwrap());
            buffer &= (1 << bits) - 1;
        }
    }
    out
}

/// Asserts the transaction failed with exactly this perpathon error, so a test
/// proves WHICH check fired and not merely that something failed.
pub fn assert_anchor_err<T: Debug>(
    result: Result<T, FailedTransactionMetadata>,
    expected: PerpathonError,
) {
    assert_custom_err(result, u32::from(expected), expected);
}

/// `assert_anchor_err` for an error that is not a `PerpathonError`, e.g. one
/// of Anchor's own account checks.
pub fn assert_framework_err<T: Debug>(
    result: Result<T, FailedTransactionMetadata>,
    expected: anchor_lang::error::ErrorCode,
) {
    assert_custom_err(result, expected.into(), expected);
}

/// `assert_anchor_err` for a pm-AMM error code (`PM_AMM_*`). The logs must
/// show pm-AMM itself failing with it: its codes start at 6000 like
/// perpathon's, so the code alone does not say which program refused.
pub fn assert_pm_amm_err<T: Debug>(result: Result<T, FailedTransactionMetadata>, code: u32) {
    let failed = assert_custom_err(result, code, format!("pm-AMM error {code}"));
    let line = format!(
        "Program {} failed: custom program error: {code:#x}",
        pm_amm::ID
    );
    assert!(
        failed.meta.logs.contains(&line),
        "custom error {code} did not come from pm-AMM\n{}",
        failed.meta.pretty_logs()
    );
}

/// `PrecompileError::InvalidSignature`, as the ed25519 program reports it.
pub const ED25519_INVALID_SIGNATURE: u32 = 2;

/// Asserts the ed25519 program, at transaction index `ed25519_index`, refused
/// the signature: the transaction failed before the program ran.
pub fn assert_signature_rejected<T: Debug>(
    result: Result<T, FailedTransactionMetadata>,
    ed25519_index: u8,
) {
    match result {
        Ok(ok) => panic!("expected a bad signature, but the transaction succeeded: {ok:?}"),
        Err(failed) => assert_eq!(
            failed.err,
            TransactionError::InstructionError(
                ed25519_index,
                InstructionError::Custom(ED25519_INVALID_SIGNATURE)
            ),
            "{}",
            failed.meta.pretty_logs()
        ),
    }
}

/// Asserts the Pyth Pro program refused the message inside the CPI with
/// `expected`, logging `signature verification error: <reason>`.
pub fn assert_pro_rejected<T: Debug>(
    result: Result<T, FailedTransactionMetadata>,
    expected: InstructionError,
    reason: &str,
) {
    let failed = match result {
        Ok(ok) => panic!("expected Pyth Pro to refuse ({reason}), but it succeeded: {ok:?}"),
        Err(failed) => failed,
    };
    match &failed.err {
        TransactionError::InstructionError(_, actual) if *actual == expected => {}
        other => panic!(
            "expected {expected:?} ({reason}), got {other:?}
{}",
            failed.meta.pretty_logs()
        ),
    }
    let line = format!("Program log: signature verification error: {reason}");
    assert!(
        failed.meta.logs.contains(&line),
        "Pyth Pro did not log `{line}`
{}",
        failed.meta.pretty_logs()
    );
}

/// Asserts the transaction failed with custom error `code`, and returns the
/// failure for further checks.
fn assert_custom_err<T: Debug>(
    result: Result<T, FailedTransactionMetadata>,
    code: u32,
    expected: impl Debug,
) -> FailedTransactionMetadata {
    let failed = match result {
        Ok(ok) => panic!("expected {expected:?}, but the transaction succeeded: {ok:?}"),
        Err(failed) => failed,
    };
    match &failed.err {
        TransactionError::InstructionError(_, InstructionError::Custom(actual))
            if *actual == code => {}
        other => panic!(
            "expected {expected:?} (custom error {code}), got {other:?}\n{}",
            failed.meta.pretty_logs()
        ),
    }
    failed
}
