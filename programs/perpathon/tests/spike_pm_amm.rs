//! Test A (spike): can a perpathon PDA create and resolve a pm-AMM market
//! through CPI? Runs against the pm-AMM and Metaplex Token Metadata programs
//! dumped from devnet into `tests/fixtures/`.

use {
    anchor_lang::{
        prelude::{Clock, Pubkey},
        solana_program::{
            instruction::{error::InstructionError, Instruction},
            program_option::COption,
            program_pack::Pack,
            system_program,
        },
        AccountDeserialize, InstructionData, ToAccountMetas,
    },
    litesvm::{
        types::{FailedTransactionMetadata, TransactionMetadata},
        LiteSVM,
    },
    litesvm_token::{get_spl_account, spl_token, CreateAssociatedTokenAccount, MintTo},
    perpathon::{
        pm_amm,
        spike::{SPIKE_AUTH_SEED, SPIKE_MARKET_NAME},
    },
    solana_compute_budget_interface::ComputeBudgetInstruction,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_sdk::{
        account::Account, native_token::LAMPORTS_PER_SOL, pubkey, sysvar,
        transaction::TransactionError,
    },
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
    std::path::PathBuf,
};

/// Devnet mUSDC (6 decimals). Recreated locally at the same address.
const MUSDC: Pubkey = pubkey!("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const MUSDC_DECIMALS: u8 = 6;
const TOKEN_METADATA_ID: Pubkey = pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

const MARKET_ID: u64 = 42;
const INITIAL_PRICE_BPS: u16 = 3200;
/// pm-AMM `initialize_market` requires `end_ts > now + 300` (MIN_DURATION_SECS);
/// the plan's `now + 100` fails with InvalidDuration (6012). Use the minimum.
const MARKET_DURATION_SECS: i64 = 301;
const LIQUIDITY: u64 = 50_000_000;

/// pm-AMM stores `Market.winning_side` as 0 = unresolved, 1 = Yes, 2 = No
/// (pm-AMM `state.rs`), not as the `Side` enum ordinal.
const WINNING_SIDE_YES: u8 = 1;
/// pm-AMM `Unauthorized` error code (IDL). `pm_amm::error` is compiled out
/// under `idl-build`, which `anchor build` uses to compile test targets.
const PM_AMM_UNAUTHORIZED: u32 = 6008;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures")
        .join(name)
}

fn cu_limit() -> Instruction {
    ComputeBudgetInstruction::set_compute_unit_limit(1_400_000)
}

fn spike_auth() -> Pubkey {
    Pubkey::find_program_address(&[SPIKE_AUTH_SEED], &perpathon::ID).0
}

struct MarketAccounts {
    market: Pubkey,
    yes_mint: Pubkey,
    no_mint: Pubkey,
    vault: Pubkey,
    yes_metadata: Pubkey,
    no_metadata: Pubkey,
}

impl MarketAccounts {
    fn derive(market_id: u64) -> Self {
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

struct Env {
    svm: LiteSVM,
    payer: Keypair,
    musdc_authority: Keypair,
}

impl Env {
    fn new() -> Self {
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

        // The spike_auth PDA pays rent, so it must be a data-less system account.
        svm.set_account(
            spike_auth(),
            Account {
                lamports: LAMPORTS_PER_SOL,
                data: vec![],
                owner: system_program::ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();

        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 10 * LAMPORTS_PER_SOL).unwrap();
        Self {
            svm,
            payer,
            musdc_authority,
        }
    }

    fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    fn warp_to(&mut self, unix_timestamp: i64) {
        let mut clock = self.svm.get_sysvar::<Clock>();
        clock.unix_timestamp = unix_timestamp;
        self.svm.set_sysvar(&clock);
    }

    fn send(
        &mut self,
        ixs: &[Instruction],
        signer: &Keypair,
    ) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        let blockhash = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(ixs, Some(&self.payer.pubkey()), &blockhash);
        let signers: Vec<&Keypair> = if signer.pubkey() == self.payer.pubkey() {
            vec![&self.payer]
        } else {
            vec![&self.payer, signer]
        };
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &signers).unwrap();
        self.svm.send_transaction(tx)
    }

    fn send_ok(
        &mut self,
        label: &str,
        ixs: &[Instruction],
        signer: &Keypair,
    ) -> TransactionMetadata {
        self.send(ixs, signer)
            .unwrap_or_else(|e| panic!("{label} failed: {:?}\n{}", e.err, e.meta.pretty_logs()))
    }

    fn spike_create_market(&mut self, market_id: u64, end_ts: i64) -> TransactionMetadata {
        let m = MarketAccounts::derive(market_id);
        let ix = Instruction::new_with_bytes(
            perpathon::ID,
            &perpathon::instruction::SpikeCreateMarket {
                market_id,
                end_ts,
                initial_price_bps: INITIAL_PRICE_BPS,
            }
            .data(),
            perpathon::accounts::SpikeCreateMarket {
                spike_auth: spike_auth(),
                market: m.market,
                collateral_mint: MUSDC,
                yes_mint: m.yes_mint,
                no_mint: m.no_mint,
                vault: m.vault,
                yes_metadata: m.yes_metadata,
                no_metadata: m.no_metadata,
                token_metadata_program: TOKEN_METADATA_ID,
                system_program: system_program::ID,
                token_program: spl_token::ID,
                rent: sysvar::rent::ID,
                pm_amm_program: pm_amm::ID,
            }
            .to_account_metas(None),
        );
        let payer = self.payer.insecure_clone();
        self.send_ok("spike_create_market", &[cu_limit(), ix], &payer)
    }

    fn deposit_liquidity(&mut self, market_id: u64, lp: &Keypair, amount: u64) {
        let m = MarketAccounts::derive(market_id);
        let lp_usdc = CreateAssociatedTokenAccount::new(&mut self.svm, lp, &MUSDC)
            .send()
            .unwrap();
        MintTo::new(&mut self.svm, &self.payer, &MUSDC, &lp_usdc, amount)
            .owner(&self.musdc_authority)
            .send()
            .unwrap();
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
                user_collateral: lp_usdc,
                lp_position,
                system_program: system_program::ID,
                token_program: spl_token::ID,
            }
            .to_account_metas(None),
        );
        // The first deposit (L_0 bootstrap) needs more than the default 200k CU.
        let deposited = self.send_ok("deposit_liquidity", &[cu_limit(), ix], lp);
        println!("deposit_liquidity CU: {}", deposited.compute_units_consumed);
    }

    fn market(&self, market_id: u64) -> pm_amm::accounts::Market {
        let account = self
            .svm
            .get_account(&MarketAccounts::derive(market_id).market)
            .expect("market account exists");
        pm_amm::accounts::Market::try_deserialize(&mut account.data.as_slice()).unwrap()
    }
}

#[test]
fn pda_can_create_and_resolve_market() {
    let mut env = Env::new();
    let now = env.now();
    let end_ts = now + MARKET_DURATION_SECS;

    // 1. Our program creates the market; the spike_auth PDA is authority and payer.
    let created = env.spike_create_market(MARKET_ID, end_ts);
    println!("spike_create_market CU: {}", created.compute_units_consumed);
    let market = env.market(MARKET_ID);
    assert_eq!(market.authority, spike_auth());
    assert_eq!(market.end_ts, end_ts);
    assert_eq!(
        &market.name[..SPIKE_MARKET_NAME.len()],
        SPIKE_MARKET_NAME.as_bytes()
    );
    assert!(!market.resolved);

    // 2. A second wallet adds liquidity straight to pm-AMM.
    let lp = Keypair::new();
    env.svm.airdrop(&lp.pubkey(), LAMPORTS_PER_SOL).unwrap();
    env.deposit_liquidity(MARKET_ID, &lp, LIQUIDITY);
    let vault: spl_token::state::Account =
        get_spl_account(&env.svm, &MarketAccounts::derive(MARKET_ID).vault).unwrap();
    assert_eq!(vault.amount, LIQUIDITY);

    // 3. After expiry our program resolves it, signing as the PDA.
    env.warp_to(end_ts + 1);
    let ix = Instruction::new_with_bytes(
        perpathon::ID,
        &perpathon::instruction::SpikeResolveMarket { yes: true }.data(),
        perpathon::accounts::SpikeResolveMarket {
            spike_auth: spike_auth(),
            market: MarketAccounts::derive(MARKET_ID).market,
            pm_amm_program: pm_amm::ID,
        }
        .to_account_metas(None),
    );
    let payer = env.payer.insecure_clone();
    let resolved = env.send_ok("spike_resolve_market", &[ix], &payer);
    println!(
        "spike_resolve_market CU: {}",
        resolved.compute_units_consumed
    );

    // 4. pm-AMM recorded YES as the winner (its own log confirms the encoding).
    assert!(
        resolved.logs.iter().any(|l| l.contains("winning_side=Yes")),
        "{}",
        resolved.pretty_logs()
    );
    let market = env.market(MARKET_ID);
    assert!(market.resolved);
    assert_eq!(market.winning_side, WINNING_SIDE_YES);
}

#[test]
fn random_signer_cannot_resolve() {
    let mut env = Env::new();
    let end_ts = env.now() + MARKET_DURATION_SECS;
    env.spike_create_market(MARKET_ID, end_ts);
    env.warp_to(end_ts + 1);

    let random = Keypair::new();
    let ix = Instruction::new_with_bytes(
        pm_amm::ID,
        &pm_amm::client::args::ResolveMarket {
            winning_side: pm_amm::types::Side::Yes,
        }
        .data(),
        pm_amm::client::accounts::ResolveMarket {
            signer: random.pubkey(),
            market: MarketAccounts::derive(MARKET_ID).market,
        }
        .to_account_metas(None),
    );
    let err = env
        .send(&[ix], &random)
        .expect_err("a random signer must not resolve the market");
    assert_eq!(
        err.err,
        TransactionError::InstructionError(0, InstructionError::Custom(PM_AMM_UNAUTHORIZED)),
        "{}",
        err.meta.pretty_logs()
    );
    assert!(!env.market(MARKET_ID).resolved);
}
