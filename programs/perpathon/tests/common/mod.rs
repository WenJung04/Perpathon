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
    litesvm::{
        types::{FailedTransactionMetadata, TransactionMetadata},
        LiteSVM,
    },
    litesvm_token::{get_spl_account, spl_token, CreateAssociatedTokenAccount, MintTo},
    perpathon::{
        constants::{
            BTC_PRICE_FEED, BTC_USD_FEED_ID, ETH_PRICE_FEED, ETH_USD_FEED_ID, LEAGUE_SEED,
            MARKET_AUTH_SEED, MARKET_BTC, MARKET_ETH, MARKET_SOL, NUM_MARKETS, SOL_PRICE_FEED,
            SOL_USD_FEED_ID,
        },
        errors::PerpathonError,
        pm_amm::{
            self,
            types::{Side, SwapDirection},
        },
        state::League,
        CreateLeagueParams,
    },
    pyth_solana_receiver_sdk::price_update::{
        FeedId, PriceFeedMessage, PriceUpdateV2, VerificationLevel,
    },
    solana_account::Account,
    solana_compute_budget_interface::ComputeBudgetInstruction,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
    solana_transaction_error::TransactionError,
    std::{fmt::Debug, mem::size_of, path::PathBuf, sync::Arc},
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

/// The Pyth Solana Receiver program (`rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`),
/// owner of every `PriceUpdateV2` account. Neither it nor the push oracle is
/// deployed in the SVM: price accounts are written directly.
pub const PYTH_RECEIVER_ID: Pubkey = pyth_solana_receiver_sdk::ID;

/// `TestEnv::new` starts every market at these prices (SOL, BTC, ETH), in USD.
pub const DEFAULT_PRICES_USD: [i64; NUM_MARKETS] = [100, 100_000, 4_000];

/// Pyth's exponent for the test prices; the raw price is `price_e6 * 100`.
const TEST_PRICE_EXPONENT: i32 = -8;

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
        let mut env = Self {
            svm,
            payer,
            creator: Arc::new(creator),
            musdc_authority,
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

    /// Publishes the price of `market` (USD x 1e6) at the market's pinned
    /// push-oracle feed account, as a fully verified update: exponent -8,
    /// tiny confidence, posted in the current slot.
    pub fn set_price(&mut self, market: u8, price_e6: i64, publish_ts: i64) {
        self.set_price_account(
            price_address(market),
            feed_id_of(market),
            price_e6,
            publish_ts,
        );
    }

    /// Resets all three markets to `DEFAULT_PRICES_USD`, published now.
    pub fn set_default_prices(&mut self) {
        let now = self.now();
        for (market, usd) in (0u8..).zip(DEFAULT_PRICES_USD) {
            self.set_price(market, usd * 1_000_000, now);
        }
    }

    /// Lower-level `set_price`: a fully verified price update for an arbitrary
    /// `feed_id`, at an arbitrary `address`.
    pub fn set_price_account(
        &mut self,
        address: Pubkey,
        feed_id: FeedId,
        price_e6: i64,
        publish_ts: i64,
    ) {
        let slot = self.svm.get_sysvar::<Clock>().slot;
        let update = price_update(feed_id, price_e6, publish_ts, slot);
        self.write_price_update(address, PYTH_RECEIVER_ID, &update);
    }

    /// Lowest level: writes `update` (with its Anchor discriminator) to
    /// `address`, owned by `owner`. Lets a test forge an unverified update or
    /// a price account owned by the wrong program.
    pub fn write_price_update(&mut self, address: Pubkey, owner: Pubkey, update: &PriceUpdateV2) {
        let mut data = Vec::with_capacity(PriceUpdateV2::LEN);
        update
            .try_serialize(&mut data)
            .expect("serialize price update");
        self.svm
            .set_account(
                address,
                Account {
                    lamports: self.svm.minimum_balance_for_rent_exemption(data.len()),
                    data,
                    owner,
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .unwrap();
    }

    /// `player` trades `size_delta` (base asset, e6, signed) of `market`
    /// against the default price accounts.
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
        self.try_trade_with_prices(player, league, market, size_delta, price_addresses())
    }

    /// `try_trade` with explicit `[sol, btc, eth]` price accounts.
    pub fn try_trade_with_prices(
        &mut self,
        player: &Keypair,
        league: Pubkey,
        market: u8,
        size_delta: i64,
        [sol_price, btc_price, eth_price]: [Pubkey; NUM_MARKETS],
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = Instruction::new_with_bytes(
            perpathon::ID,
            &perpathon::instruction::Trade {
                market_index: market,
                size_delta,
            }
            .data(),
            perpathon::accounts::Trade {
                player: player.pubkey(),
                league,
                sol_price,
                btc_price,
                eth_price,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[player])
    }

    /// Permissionless: the fee payer cranks the liquidation of league slot `slot`.
    pub fn liquidate(&mut self, league: Pubkey, slot: u8) -> TransactionMetadata {
        self.try_liquidate(league, slot)
            .unwrap_or_else(|e| panic!("liquidate failed: {:?}\n{}", e.err, e.meta.pretty_logs()))
    }

    pub fn try_liquidate(
        &mut self,
        league: Pubkey,
        slot: u8,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        self.try_liquidate_with_prices(league, slot, price_addresses())
    }

    /// `try_liquidate` with explicit `[sol, btc, eth]` price accounts.
    pub fn try_liquidate_with_prices(
        &mut self,
        league: Pubkey,
        slot: u8,
        [sol_price, btc_price, eth_price]: [Pubkey; NUM_MARKETS],
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = Instruction::new_with_bytes(
            perpathon::ID,
            &perpathon::instruction::Liquidate { slot }.data(),
            perpathon::accounts::Liquidate {
                cranker: self.payer.pubkey(),
                league,
                sol_price,
                btc_price,
                eth_price,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[])
    }

    /// Permissionless: the fee payer cranks the next checkpoint.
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
        self.try_run_checkpoint_with_prices(league, price_addresses())
    }

    /// `try_run_checkpoint` with explicit `[sol, btc, eth]` price accounts.
    pub fn try_run_checkpoint_with_prices(
        &mut self,
        league: Pubkey,
        prices: [Pubkey; NUM_MARKETS],
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let ix = self.run_checkpoint_ix_with_prices(league, prices);
        self.send(&[ix], &[])
    }

    /// The bare `run_checkpoint` instruction, for tests that add a compute
    /// budget instruction in front of it.
    pub fn run_checkpoint_ix(&self, league: Pubkey) -> Instruction {
        self.run_checkpoint_ix_with_prices(league, price_addresses())
    }

    fn run_checkpoint_ix_with_prices(
        &self,
        league: Pubkey,
        [sol_price, btc_price, eth_price]: [Pubkey; NUM_MARKETS],
    ) -> Instruction {
        Instruction::new_with_bytes(
            perpathon::ID,
            &perpathon::instruction::RunCheckpoint {}.data(),
            perpathon::accounts::RunCheckpoint {
                cranker: self.payer.pubkey(),
                league,
                sol_price,
                btc_price,
                eth_price,
            }
            .to_account_metas(None),
        )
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

/// `market`'s price account: the pinned Pyth push-oracle feed account, the
/// only one the program accepts.
pub fn price_address(market: u8) -> Pubkey {
    match market {
        MARKET_SOL => SOL_PRICE_FEED,
        MARKET_BTC => BTC_PRICE_FEED,
        MARKET_ETH => ETH_PRICE_FEED,
        _ => panic!("no such market {market}"),
    }
}

/// `[sol, btc, eth]` price account addresses, the order `trade` and
/// `liquidate` take them in.
pub fn price_addresses() -> [Pubkey; NUM_MARKETS] {
    [MARKET_SOL, MARKET_BTC, MARKET_ETH].map(price_address)
}

/// The Pyth feed ID of `market`'s USD price.
pub fn feed_id_of(market: u8) -> FeedId {
    match market {
        MARKET_SOL => SOL_USD_FEED_ID,
        MARKET_BTC => BTC_USD_FEED_ID,
        MARKET_ETH => ETH_USD_FEED_ID,
        _ => panic!("no such market {market}"),
    }
}

/// A fully verified update with exponent -8 and a small confidence interval.
pub fn price_update(
    feed_id: FeedId,
    price_e6: i64,
    publish_ts: i64,
    posted_slot: u64,
) -> PriceUpdateV2 {
    let raw_price = price_e6 * 100;
    PriceUpdateV2 {
        write_authority: Pubkey::default(),
        verification_level: VerificationLevel::Full,
        price_message: PriceFeedMessage {
            feed_id,
            price: raw_price,
            conf: 1_000,
            exponent: TEST_PRICE_EXPONENT,
            publish_time: publish_ts,
            prev_publish_time: publish_ts - 1,
            ema_price: raw_price,
            ema_conf: 1_000,
        },
        posted_slot,
    }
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
