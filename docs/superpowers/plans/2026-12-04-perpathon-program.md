# Perpathon On-Chain Program Implementation Plan (Plan 1 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the `perpathon` Anchor program to devnet. It must run a full survival league (create, join, start, trade, liquidate, checkpoints, finish, claim) and create and settle pm-AMM spectator markets through CPI. A smoke script proves this on devnet.

**Architecture:**
- One zero-copy `League` account holds every player slot.
- Prices come from Pyth `PriceUpdateV2` accounts that we keep fresh on devnet with Pyth's price pusher.
- The program calls PREDICT's pm-AMM through `declare_program!`, signing with a data-less `market_authority` PDA.
- Day 1 starts with two tests of the riskiest assumptions (Tasks 2 and 3). Their results can switch tasks 3, 6 and 8 to the fallbacks named in the spec.

**Tech Stack:** Rust, Anchor 1.x (latest via `avm`; anchor-lang.com shows 1.2.2 as of 4 Dec 2026), `anchor-spl`, `pyth-solana-receiver-sdk` 2.x, LiteSVM (+ `litesvm-token`) for tests, TypeScript (Node 24, npm) with `@anchor-lang/core` + `@solana/web3.js` v1 for scripts. The Solana and Anchor toolchain runs in WSL2 Ubuntu; Node scripts run on Windows.

**Spec:** `docs/superpowers/specs/2026-12-04-perpathon-design.md`

**Later plans** (written after this one lands; each produces working software of its own):
- Plan 2: keeper, frontend and `/stats`
- Plan 3: traction events and submission (video, README, slides)

## Global Constraints
- Deadline: submissions close **Tue 8 Dec 2026, 4:00pm ET**. This plan must be finished by the end of **Sat 5 Dec**.
- Cluster: Solana **devnet** only.
- pm-AMM program ID: `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`.
- Collateral: mUSDC mint `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`, 6 decimals. Faucet: `POST https://pm-amm-devnet.vercel.app/api/faucet` with body `{"wallet":"<pubkey>"}`.
- Pyth receiver program ID: `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`. Feed IDs (check them against Pyth's price-feed-IDs page in Task 3):
  - SOL/USD `0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d`
  - BTC/USD `0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43`
  - ETH/USD `0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace`
- Market index: 0 = SOL, 1 = BTC, 2 = ETH.
- Units: prices and chips are i64 "e6" (1 chip = 1 USD of notional = 1_000_000 units); sizes are i64 base-asset e6. Use i128 for intermediate products, and checked math throughout.
- Constants:
  - `MAX_PLAYERS = 48`
  - `START_CHIPS_E6 = 10_000_000_000` (10,000 chips)
  - `TAKER_FEE_BPS = 5`
  - `MAX_PRICE_AGE_SECS = 60`
  - `MAX_FEATURED = 8`
  - `MIN_PLAYERS = 2`
- Defaults:
  - `buy_in` 10_000_000 (10 mUSDC), `num_checkpoints` 4, `cut_bps` 2500, `max_leverage` 20, `maint_bps` 500, `creator_fee_bps` 500
  - Sprint `checkpoint_interval` 600 s, Marathon 86_400 s
  - spectator `initial_price_bps` 3200, seeded with 50_000_000 (50 mUSDC)
- `create_league` validation:
  - `start_ts > now`
  - `checkpoint_interval >= 60`
  - `1 <= num_checkpoints <= 10`
  - `1 <= cut_bps <= 5000`
  - `1 <= max_leverage <= 50`
  - `maint_bps * max_leverage <= 10_000` (so the 500 bps / 20x defaults are valid)
  - `creator_fee_bps <= 2000`
  - `buy_in > 0`
- Secrets: keypairs live outside the repo (`~/.config/solana/` in WSL) or in a git-ignored `.keys/` folder. Never commit a keypair, a `.env` file or an API key.
- WSL commands run from Git Bash as `wsl.exe -d Ubuntu-24.04 -- bash -lc "cd /mnt/c/Perpathon && <cmd>"`. Node commands run natively on Windows in `c:\Perpathon`.

## Review Focus
1. **Stale or absent price** (pusher stopped): `trade`, `liquidate` and `run_checkpoint` must fail with `StalePrice` and never mark at an old price. Test in Task 6.
2. **The wrong feed in a price slot** (BTC account passed as SOL): reject with `WrongPriceFeed`. Test in Task 6.
3. **The same wallet joins twice, or a 49th player joins**: `AlreadyJoined` / `LeagueFull`. Test in Task 5.
4. **Checkpoint triggered early or twice, and trades after the stage closes but before the trigger**: `CheckpointNotDue` / `StageClosed`. Test in Task 7.
5. **Payout rounding**: the sum of survivor payouts plus the creator fee must never exceed the pot, the last claimer must still be paid, and a double claim gives `AlreadyClaimed`. Test in Task 7.

---

### Task 1: Toolchain and Anchor workspace

**Files:**
- Create (by `anchor init`, then trimmed): `Anchor.toml`, `Cargo.toml`, `programs/perpathon/Cargo.toml`, `programs/perpathon/src/lib.rs`, `.gitignore`, `rust-toolchain.toml` if generated
- Modify: `README.md` (one "Dev setup" section)

**Interfaces:**
- Produces:
  - a workspace where `anchor build` emits `target/deploy/perpathon.so`, `target/idl/perpathon.json` and `target/types/perpathon.ts`
  - program ID in `declare_id!`, with its keypair at `target/deploy/perpathon-keypair.json` (git-ignored)
  - `Anchor.toml` `[provider] cluster = "devnet"`

- [ ] **Step 1 (user action): install Ubuntu in WSL.**
  - Run `wsl --install -d Ubuntu-24.04` in an admin PowerShell, then create the Linux user when prompted.
  - Check: `wsl.exe -l -v` lists `Ubuntu-24.04` as VERSION 2.
- [ ] **Step 2: install the toolchain inside Ubuntu.**
  - Install build-essential, pkg-config, libssl-dev and libudev-dev with apt.
  - Run the one-command quick install from https://solana.com/docs/intro/installation (copy the command from the page). It installs Rust, the Solana CLI (Agave), Anchor through `avm`, Surfpool, Node.js and Yarn.
  - If that fails, install each tool separately as that page's "dependencies" section describes. For `avm`, use the command on https://www.anchor-lang.com/docs/installation.
  - Then `avm install latest && avm use latest`.
  - Check: `solana --version`, `anchor --version` (prints 1.x), `surfpool --version` and `cargo build-sbf --version` all succeed.
  - Confirm that `pyth-solana-receiver-sdk`'s latest 2.x supports the installed Anchor 1.x version (check its crates.io dependency on `anchor-lang`). If it doesn't, pin Anchor to the newest version it supports.
- [ ] **Step 3: create the wallet, fund it, and set up config and the RPC key.**
  - `solana-keygen new -o ~/.config/solana/id.json` and `solana config set -u devnet`.
  - **User action:** fund it with **6+ devnet SOL**: faucet.solana.com (GitHub login) plus the Helius/QuickNode faucets. Also create a free Helius account and note the devnet RPC URL.
  - Check: `solana balance` shows ≥ 6 SOL.
- [ ] **Step 4: scaffold the workspace.**
  - `anchor init perpathon` in a temp folder, using the default LiteSVM test template.
  - Move its contents into `/mnt/c/Perpathon`, keeping the existing `README.md` and `docs/`.
  - Add `.keys/`, `target/`, `node_modules/`, `.env*` and `test-ledger/` to `.gitignore`.
- [ ] **Step 5: build and test.**
  - Run `anchor build` then `anchor test --skip-deploy` (or the template's `cargo test`).
  - Expected: the template test passes, and `target/deploy/perpathon.so` exists.
- [ ] **Step 6: write the README and commit.**
  - Add a "Dev setup" section to `README.md` listing the WSL commands from Steps 2–5.
  - `git add -A && git commit -m "chore: scaffold Anchor 1.0 workspace for perpathon"`

---

### Task 2: Test A, pm-AMM market created and settled through CPI by a PDA

**Files:**
- Create: `idls/pm_amm.json`, `tests/fixtures/pm_amm.so`, `tests/fixtures/mpl_token_metadata.so`, `programs/perpathon/src/spike.rs`, `programs/perpathon/tests/spike_pm_amm.rs`
- Modify: `programs/perpathon/src/lib.rs` (`declare_program!(pm_amm);` plus 2 spike instructions), `programs/perpathon/Cargo.toml` (dev-deps `litesvm`, `litesvm-token`, `solana-sdk`)

**Interfaces:**
- Produces:
  - `crate::pm_amm` module (CPI and client builders)
  - fixture paths `tests/fixtures/pm_amm.so` and `tests/fixtures/mpl_token_metadata.so`
  - a written verdict at the bottom of the spec's §9 (`Test A: PASS/FAIL, details`)

- [ ] **Step 1: get the pm-AMM IDL.**
  - Try the on-chain IDL first: `anchor idl fetch GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y --provider.cluster devnet -o idls/pm_amm.json`.
  - If there is none, download `https://raw.githubusercontent.com/sparkfun-labs/pm-amm/main/idl/pm_amm.json`.
  - Check: the file contains `initialize_market`, `deposit_liquidity`, `swap`, `resolve_market` and `claim_winnings`.
- [ ] **Step 2: dump the deployed programs into fixtures.**
  - `solana program dump -u d GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y tests/fixtures/pm_amm.so`
  - `solana program dump -u d metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s tests/fixtures/mpl_token_metadata.so`
  - Check: both files are larger than 100 KB.
- [ ] **Step 3: add the spike instructions in `spike.rs`, signed by PDA `["spike_auth"]`.**
  - `spike_create_market(ctx, market_id: u64, end_ts: i64, initial_price_bps: u16)` passes the pm-AMM `initialize_market` accounts through and calls `pm_amm::cpi::initialize_market` with `CpiContext::new_with_signer`. The authority is the PDA.
  - `spike_resolve_market(ctx, yes: bool)` calls `pm_amm::cpi::resolve_market` with `Side::Yes` or `Side::No`.
  - The `spike_auth` PDA is `SystemAccount`, so it can pay rent through `invoke_signed`.
  - Pass the market name as `"PRP-SPIKE"`. If initialize fails on name length, record the limit found.
- [ ] **Step 4: write the test `spike_pm_amm.rs::pda_can_create_and_resolve_market`.**
  - Setup in LiteSVM:
    - load `perpathon.so`, `pm_amm.so` and `mpl_token_metadata.so`
    - create mUSDC as a local 6-decimal mint, at the same address via `svm.set_account` with a mint layout, so the program sees the real mint ID
    - fund `spike_auth` with 1 SOL
  - Then:
    1. Call `spike_create_market(42, now+100, 3200)`.
    2. A second wallet calls pm-AMM `deposit_liquidity` with 50_000_000, built with `pm_amm::client` builders.
    3. Warp the clock to `now+101` and call `spike_resolve_market(true)`.
    4. Assert that the market account's resolved/winning field (per the IDL) is Yes.
  - Also add `random_signer_cannot_resolve`: calling pm-AMM `resolve_market` directly with a random signer must fail.
- [ ] **Step 5: run it.**
  - `anchor build && cargo test -p perpathon --test spike_pm_amm -- --nocapture`
  - Expected: both tests PASS.
- [ ] **Step 6: record the verdict in the spec's §9.**
  - **PASS:** Task 8 uses the CPI path.
  - **FAIL:** write the exact error. Task 8 switches to the fallback: the keeper wallet is the market authority, and `register_spectator_market` plus `scripts/verify-resolution.ts` replace the CPI instructions.
- [ ] **Step 7: commit**
  - `git commit -m "spike: pm-AMM market create/resolve via PDA CPI"`

---

### Task 3: Test B, fresh Pyth prices on devnet

**Files:**
- Create: `package.json` (workspace root, npm), `tsconfig.json`, `config/devnet.json`, `scripts/read-prices.ts`, `scripts/pusher/price-config.yaml`, `.env.example` (`HELIUS_RPC_URL=`, `PYTH_HERMES_URL=`, `PYTH_API_KEY=`, `KEYPAIR_PATH=`)

**Interfaces:**
- Produces:
  - `config/devnet.json`:
    `{ "rpc": string, "perpathonProgramId": string, "pmAmmProgramId": string, "mint": string, "feeds": { "SOL": {"id": hex, "account": base58}, "BTC": {...}, "ETH": {...} }, "pythShardId": number, "verificationLevel": "Full" | "Partial" }`
  - Later tasks and Plan 2 read every address from this file.

- [ ] **Step 1: install the Pyth and Solana packages and look up the feed accounts.**
  - `npm i -D typescript tsx @types/node` and `npm i @solana/web3.js @anchor-lang/core @pythnetwork/pyth-solana-receiver @pythnetwork/hermes-client`.
  - Derive the 3 feed account addresses for **shard 7** with `getPriceFeedAccountAddress(7, feedId)`. Shard 7 is ours, so nobody else's pusher interferes.
- [ ] **Step 2: start the price pusher.**
  - Install `@pythnetwork/price-pusher`.
  - Write `price-config.yaml` for the 3 feeds with a 5 s update and 0.1% deviation trigger.
  - Run its `solana` subcommand against Helius devnet with shard 7 and the funded keypair. Follow the package README for the exact flags.
  - **User action if the public Hermes endpoint rejects requests:** get a Pyth API key and put it in `.env`.
- [ ] **Step 3: write `scripts/read-prices.ts`.**
  - For each feed, print `price`, `exponent`, `publish_time`, age in seconds and `verification_level`.
  - Exit 1 if any feed is more than 30 s old.
- [ ] **Step 4: run it.**
  - Run `npx tsx scripts/read-prices.ts` twice, 15 s apart.
  - Expected: all 3 feeds are fresh, and the `publish_time` values increase between runs.
- [ ] **Step 5: record the result.**
  - Write `verificationLevel` into `config/devnet.json`. If it is `Partial`, Task 6 reads prices with the custom-verification-level variant, requiring `Partial { num_signatures: 5 }`.
  - **If the pusher cannot run:** record "Fallback A". Task 6's price accounts then become the per-transaction posted `PriceUpdateV2` accounts, so the program interface stays the same.
- [ ] **Step 6: commit**
  - `git commit -m "chore: devnet Pyth price feeds via price pusher (shard 7)"`

---

### Task 4: Pure maths (`math.rs`)

**Files:**
- Create: `programs/perpathon/src/math.rs` (with `#[cfg(test)] mod tests`), `programs/perpathon/src/constants.rs`, `programs/perpathon/src/errors.rs`

**Interfaces:**
- Produces:
  - `pub struct Position { pub size: i64, pub entry: i64 }`: `Pod`, `#[repr(C)]`, also used in state
  - `pub fn normalize_price(price: i64, expo: i32) -> Result<i64>`: e6 result
  - `pub fn apply_fill(pos: Position, delta: i64, price: i64) -> Result<(Position, i64 /*realized_pnl_e6*/)>`
  - `pub fn notional(positions: &[Position; 3], marks: &[i64; 3]) -> Result<i64>`
  - `pub fn equity(cash: i64, positions: &[Position; 3], marks: &[i64; 3]) -> Result<i64>`
  - `pub fn taker_fee(notional_delta: i64) -> i64`: 5 bps, floor
  - `pub fn is_liquidatable(equity: i64, notional: i64, maint_bps: u16) -> bool`: `equity <= 0 || equity*10_000 < notional*maint_bps` (i128)
  - `pub fn margin_ok(post_equity: i64, post_notional: i64, pre_notional: i64, max_leverage: u16) -> bool`: `post_equity > 0 && (post_notional <= post_equity*max_leverage || post_notional <= pre_notional)`
  - `pub struct RankEntry { pub slot: u8, pub equity: i64, pub active: bool, pub join_index: u8 }`
  - `pub fn select_cuts(alive: &[RankEntry], cut_bps: u16) -> Vec<u8>`: slots to eliminate
  - `pub fn payout(distributable: u64, final_equity: u64, total_final_equity: u64) -> u64`: u128 floor
  - `PerpathonError` enum: `StalePrice, WrongPriceFeed, AlreadyJoined, LeagueFull, RegistrationClosed, NotLive, StageClosed, CheckpointNotDue, NotAlive, NotLiquidatable, MarginExceeded, ZeroSize, AlreadyClaimed, NothingToClaim, InvalidParams, NotFinished, NotFeatured, MarketExists, MathOverflow, Unauthorized`

- [ ] **Step 1: write the failing tests in `math.rs`.**

```rust
#[test] fn normalize_expo_minus_8() { assert_eq!(normalize_price(15_012_345_678, -8).unwrap(), 150_123_456); }
#[test] fn normalize_expo_minus_5() { assert_eq!(normalize_price(1_500_000, -5).unwrap(), 15_000_000); }
#[test] fn fill_open_add_reduce_flip_close() {
    let p0 = Position { size: 0, entry: 0 };
    let (p1, r) = apply_fill(p0, 2_000_000, 100_000_000).unwrap(); assert_eq!((p1.size, p1.entry, r), (2_000_000, 100_000_000, 0));
    let (p2, r) = apply_fill(p1, 2_000_000, 110_000_000).unwrap(); assert_eq!((p2.size, p2.entry, r), (4_000_000, 105_000_000, 0));
    let (p3, r) = apply_fill(p2, -1_000_000, 120_000_000).unwrap(); assert_eq!((p3.size, p3.entry, r), (3_000_000, 105_000_000, 15_000_000));
    let (p4, r) = apply_fill(p3, -5_000_000, 100_000_000).unwrap(); assert_eq!((p4.size, p4.entry, r), (-2_000_000, 100_000_000, -15_000_000));
    let (p5, r) = apply_fill(p4, 2_000_000, 90_000_000).unwrap(); assert_eq!((p5.size, p5.entry, r), (0, 0, 20_000_000));
}
#[test] fn equity_and_notional() {
    let pos = [Position{size:2_000_000,entry:100_000_000}, Position{size:0,entry:0}, Position{size:0,entry:0}];
    let marks = [110_000_000, 100_000_000_000, 4_000_000_000];
    assert_eq!(equity(10_000_000_000, &pos, &marks).unwrap(), 10_020_000_000);
    assert_eq!(notional(&pos, &marks).unwrap(), 220_000_000);
}
#[test] fn liquidation_threshold() {
    assert!(is_liquidatable(400_000_000, 10_000_000_000, 500));
    assert!(!is_liquidatable(600_000_000, 10_000_000_000, 500));
    assert!(is_liquidatable(0, 0, 500));
}
#[test] fn margin_rules() {
    assert!(margin_ok(10_000_000_000, 200_000_000_000, 0, 20));        // exactly 20x ok
    assert!(!margin_ok(10_000_000_000, 200_000_000_001, 0, 20));       // over 20x rejected
    assert!(margin_ok(5_000_000_000, 150_000_000_000, 160_000_000_000, 20)); // over but reducing ok
}
#[test] fn fee_is_5_bps() { assert_eq!(taker_fee(200_000_000_000), 100_000_000); }
#[test] fn cuts_bottom_quarter_ties_to_later_joiner() {
    let e = |slot, equity, join| RankEntry { slot, equity, active: true, join_index: join };
    let alive = [e(0,100,0), e(1,50,1), e(2,50,2), e(3,200,3), e(4,10,4), e(5,300,5), e(6,90,6), e(7,80,7)];
    let mut c = select_cuts(&alive, 2500); c.sort(); assert_eq!(c, vec![2, 4]);   // ceil(8*0.25)=2: equity 10, then tie at 50 -> later joiner (slot 2)
}
#[test] fn idle_players_cut_then_quarter_of_rest() {
    let alive = [
        RankEntry{slot:0,equity:500,active:false,join_index:0}, RankEntry{slot:1,equity:900,active:false,join_index:1},
        RankEntry{slot:2,equity:100,active:true,join_index:2}, RankEntry{slot:3,equity:200,active:true,join_index:3},
        RankEntry{slot:4,equity:300,active:true,join_index:4}];
    let mut c = select_cuts(&alive, 2500); c.sort(); assert_eq!(c, vec![0, 1, 2]);
}
#[test] fn always_one_survivor() {
    let alive = [RankEntry{slot:0,equity:5,active:false,join_index:0}, RankEntry{slot:1,equity:9,active:false,join_index:1}];
    assert_eq!(select_cuts(&alive, 2500), vec![0]);                     // all idle: keep best equity
    assert!(select_cuts(&alive[..1], 2500).is_empty());                 // lone player never cut
}
#[test] fn payouts_never_exceed_distributable() {
    let d = 28_500_000u64;
    let a = payout(d, 12_000_000_000, 21_000_000_000); let b = payout(d, 9_000_000_000, 21_000_000_000);
    assert_eq!((a, b), (16_285_714, 12_214_285)); assert!(a + b <= d);
}
```

- [ ] **Step 2: run the tests and confirm they fail.**
  - `cargo test -p perpathon --lib math`
  - Expected: FAIL (the functions don't exist yet).
- [ ] **Step 3: implement the functions in `math.rs`, the constants in `constants.rs` and the errors in `errors.rs`.**
  - `select_cuts` uses this algorithm:

```text
if alive.len() <= 1: return []
idle = alive where !active ; act = alive where active
if idle.len() >= alive.len():           # nobody traded
    keep = max by (equity, then lowest join_index); return all other slots
cuts = idle slots
if act.len() >= 2:
    c = min(ceil(act.len()*cut_bps/10000) max 1, act.len()-1)
    sort act by (equity asc, join_index desc); cuts += first c
return cuts
```

  - `apply_fill` uses a weighted-average entry when adding; realises `closed_qty * (price - entry) * sign(size) / 1e6` when reducing; sets entry = price on a flip and entry = 0 when flat. Reject `delta == 0` with `ZeroSize`.
- [ ] **Step 4: run the tests and confirm they pass.**
  - `cargo test -p perpathon --lib math`
  - Expected: all tests PASS.
- [ ] **Step 5: commit**
  - `git commit -m "feat: perps margin, liquidation, cut and payout math"`

---

### Task 5: League state, `create_league`, `join_league`, `start_league`, and the test harness

**Files:**
- Create: `programs/perpathon/src/state.rs`, `programs/perpathon/src/instructions/{mod.rs,create_league.rs,join_league.rs,start_league.rs}`, `programs/perpathon/tests/common/mod.rs`, `programs/perpathon/tests/league_lifecycle.rs`
- Modify: `programs/perpathon/src/lib.rs`

**Interfaces:**
- Consumes: `Position`, constants, `PerpathonError` (Task 4).
- Produces:
  - `#[account(zero_copy)] pub struct League`. Use explicit `u8` padding so `Pod` derives. Fields:
    `creator: Pubkey, mint: Pubkey, league_id: u64, buy_in: u64, start_ts: i64, checkpoint_interval: i64, pot: u64, total_final_equity: u64, trade_count: u64, volume_notional: u64, num_checkpoints: u8, checkpoints_done: u8, cut_bps: u16, max_leverage: u16, maint_bps: u16, creator_fee_bps: u16, status: u8, player_count: u8, bump: u8, auth_bump: u8, creator_fee_claimed: u8, players: [PlayerSlot; 48]`
  - `pub struct PlayerSlot` (zero-copy, Pod):
    `owner: Pubkey, cash: i64, positions: [Position; 3], final_equity: i64, spectator_market: Pubkey, status: u8, out_at_checkpoint: u8, traded_this_stage: u8, claimed: u8, join_index: u8`
  - Status constants: League `REGISTRATION=0, LIVE=1, FINISHED=2, CANCELLED=3`; Slot `EMPTY=0, ALIVE=1, LIQUIDATED=2, CUT=3, SURVIVOR=4`.
  - `League::next_checkpoint_ts(&self) -> i64` = `start_ts + (checkpoints_done+1)*checkpoint_interval`.
  - `League::end_ts(&self) -> i64` = `start_ts + num_checkpoints*checkpoint_interval`.
  - `League::slot_of(&self, owner: &Pubkey) -> Option<usize>`.
  - PDAs:
    - league `["league", creator, league_id.to_le_bytes()]`
    - market_authority `["mkt_auth", league]`
    - vault = the ATA of (league, mint)
  - `pub struct CreateLeagueParams { league_id: u64, buy_in: u64, start_ts: i64, checkpoint_interval: i64, num_checkpoints: u8, cut_bps: u16, max_leverage: u16, maint_bps: u16, creator_fee_bps: u16, market_budget_lamports: u64 }`
  - Instructions:
    - `create_league(params)`. Accounts: `creator`(signer, mut), `league`(init), `market_authority`(mut, SystemAccount, receives `market_budget_lamports`), `mint`, `vault`(init ATA), `token_program`, `associated_token_program`, `system_program`.
    - `join_league()`. Accounts: `player`(signer, mut), `league`(mut), `mint`, `player_token`(mut), `vault`(mut), `token_program`. Uses `transfer_checked` of `buy_in`; sets the slot to ALIVE with `cash = START_CHIPS_E6` and `join_index = player_count`.
    - `start_league()`. Permissionless; accounts: `league`(mut). Requires `now >= start_ts` and status REGISTRATION. Sets LIVE if `player_count >= MIN_PLAYERS`, else CANCELLED.
  - Test harness `tests/common/mod.rs`:
    `TestEnv::new() -> TestEnv` (svm with all 3 programs and the mUSDC mint), `env.warp_to(ts: i64)`, `env.new_funded_player(musdc: u64) -> Keypair`, `env.create_league(params) -> Pubkey`, `env.join(&Keypair, league)`, `env.set_price(market: u8, price_e6: i64, publish_ts: i64)` (writes a `PriceUpdateV2` owned by the Pyth receiver, expo -8), `env.league(league) -> League`, `env.default_params(start_ts) -> CreateLeagueParams` (Global Constraints defaults, interval 600)

- [ ] **Step 1: write the failing tests in `league_lifecycle.rs`.**
  - `create_and_join_two_players`:
    - `pot == 20_000_000`
    - `player_count == 2`
    - each slot is ALIVE with `cash == 10_000_000_000`
    - the vault holds 20_000_000
  - `join_twice_fails_already_joined`: error `AlreadyJoined`.
  - `forty_ninth_player_fails_league_full`: error `LeagueFull`.
  - `join_after_start_fails`: warp to `start_ts`, expect `RegistrationClosed`.
  - `start_with_one_player_cancels`: status CANCELLED.
  - `start_with_two_goes_live`: status LIVE.
  - `invalid_params_rejected`: `maint_bps=500, max_leverage=21` gives `InvalidParams`.
- [ ] **Step 2: run the tests and confirm they fail.**
  - `anchor build && cargo test -p perpathon --test league_lifecycle`
  - Expected: FAIL (compile errors or missing instructions).
- [ ] **Step 3: implement `state.rs` and the 3 instructions.** Validation exactly as in Global Constraints.
- [ ] **Step 4: run the tests and confirm they pass.**
  - Same command as Step 2. Expected: all 7 PASS.
- [ ] **Step 5: commit**
  - `git commit -m "feat: league accounts, create/join/start"`

---

### Task 6: Price reading, `trade`, `liquidate`

**Files:**
- Create: `programs/perpathon/src/price.rs`, `programs/perpathon/src/instructions/{trade.rs,liquidate.rs}`, `programs/perpathon/tests/trading.rs`
- Modify: `programs/perpathon/src/lib.rs`, `instructions/mod.rs`

**Interfaces:**
- Consumes: math (Task 4); `League`, `TestEnv` (Task 5); `config/devnet.json` verification level (Task 3).
- Produces:
  - `price::read_marks(sol: &Account<PriceUpdateV2>, btc: &..., eth: &..., clock: &Clock) -> Result<[i64; 3]>`. It checks each feed ID against the constant (otherwise `WrongPriceFeed`) and the age against `MAX_PRICE_AGE_SECS` (otherwise `StalePrice`), and normalises to e6.
  - `trade(market_index: u8, size_delta: i64)`. Accounts: `player`(signer), `league`(mut), `sol_price`, `btc_price`, `eth_price`. Requires LIVE, the slot ALIVE, and `now < next_checkpoint_ts()` (otherwise `StageClosed`). Rejects if the slot is liquidatable before the trade (`NotLiquidatable` is reserved for the opposite case; use `MarginExceeded`). Applies the fill and the taker fee, checks `margin_ok`, sets `traded_this_stage = 1`, and adds to `trade_count` and `volume_notional`.
  - `liquidate(slot: u8)`. Accounts: `cranker`(signer), `league`(mut), 3 prices. Requires LIVE, the slot ALIVE and `is_liquidatable`. Sets LIQUIDATED, `out_at_checkpoint = checkpoints_done`, zeroes positions and sets `cash = 0`.

- [ ] **Step 1: write the failing tests in `trading.rs`.**
  - `long_sol_then_close_in_profit`: SOL at 100, buy 2_000_000; SOL at 110, sell 2_000_000. Expect `cash == 10_000_000_000 + 20_000_000 - fees` (fees = `taker_fee(200_000_000) + taker_fee(220_000_000)`), `trade_count == 2`, `traded_this_stage == 1`.
  - `over_20x_rejected`: SOL at 100, buy 2_000_000_001 → `MarginExceeded`.
  - `stale_price_rejected`: publish time `now-61` → `StalePrice`.
  - `wrong_feed_rejected`: BTC account passed as `sol_price` → `WrongPriceFeed`.
  - `trade_before_start_rejected`: status REGISTRATION → `NotLive`.
  - `liquidate_underwater_player`: SOL at 100, buy 1_900_000_000 (about 19x after the fee); then SOL at 95.5 (equity about 1,355 chips < 5% of 181,450 notional) → `liquidate` succeeds and the slot is LIQUIDATED. Calling it again → `NotAlive`. (The margin check uses equity after the fee, so exactly 20x is never reachable.)
  - `liquidate_healthy_player_fails`: → `NotLiquidatable`.
- [ ] **Step 2: run the tests and confirm they fail.**
  - `anchor build && cargo test -p perpathon --test trading`
  - Expected: FAIL.
- [ ] **Step 3: implement `price.rs`, `trade.rs` and `liquidate.rs`.**
  - If Task 3 recorded `Partial`, use `get_price_no_older_than_with_custom_verification_level(..., VerificationLevel::Partial { num_signatures: 5 })`.
- [ ] **Step 4: run the tests and confirm they pass.**
  - Same command as Step 2. Expected: all 7 PASS.
- [ ] **Step 5: commit**
  - `git commit -m "feat: oracle-marked trading and liquidation"`

---

### Task 7: `run_checkpoint`, finish, `claim`, `claim_creator_fee`

**Files:**
- Create: `programs/perpathon/src/instructions/{run_checkpoint.rs,claim.rs,claim_creator_fee.rs}`, `programs/perpathon/tests/checkpoints.rs`
- Modify: `programs/perpathon/src/lib.rs`, `instructions/mod.rs`

**Interfaces:**
- Consumes: `select_cuts`, `payout`, `is_liquidatable`, `equity` (Task 4); `read_marks` (Task 6).
- Produces:
  - `run_checkpoint()`. Accounts: `cranker`(signer), `league`(mut), 3 prices. Requires LIVE and `now >= next_checkpoint_ts()` (otherwise `CheckpointNotDue`).
    1. Mark ALIVE slots that are liquidatable as LIQUIDATED.
    2. Build `RankEntry`s from the rest and apply `select_cuts` (set CUT and `out_at_checkpoint`).
    3. Reset `traded_this_stage` to 0 and increment `checkpoints_done`.
    4. If `checkpoints_done == num_checkpoints`: for each ALIVE slot, set `final_equity = equity` and mark it SURVIVOR. Set `total_final_equity` to the sum and status to FINISHED.
  - `claim()`. Accounts: `player`(signer), `league`(mut), `mint`, `vault`(mut), `player_token`(mut), `token_program`. On FINISHED with the slot SURVIVOR, pay `payout(pot - pot*creator_fee_bps/10_000, final_equity, total_final_equity)`. On CANCELLED, refund `buy_in`. Set `claimed = 1`. Errors: claimed already → `AlreadyClaimed`; otherwise → `NothingToClaim`. The vault signs with league seeds.
  - `claim_creator_fee()`. Accounts: `creator`(signer), `league`(mut), `mint`, `vault`(mut), `creator_token`(mut), `token_program`. Requires FINISHED, pays `pot*creator_fee_bps/10_000` once.

- [ ] **Step 1: write the failing tests in `checkpoints.rs`.** All use 4 players, `num_checkpoints = 2`, interval 600.
  - `checkpoint_not_due_then_due`: calling at `start+599` → `CheckpointNotDue`; at `start+600` → `checkpoints_done == 1`.
  - `trade_after_stage_close_before_crank_rejected`: at `start+600`, before the trigger → `StageClosed`.
  - `idle_and_bottom_quarter_cut`: 3 players trade, 1 is idle. After checkpoint 1, exactly 2 are CUT: the idle player, plus the lowest-equity active player (ceil(3×0.25) = 1). `out_at_checkpoint == 0` on both.
  - `full_league_finishes_and_pays`:
    - after checkpoint 2, status FINISHED and survivors are SURVIVOR
    - every survivor claims
    - the creator claims `2_000_000` (5% of 40_000_000)
    - the vault ends with `>= 0` and `<= survivors` dust units
    - a second claim → `AlreadyClaimed`
    - a cut player's claim → `NothingToClaim`
  - `cancelled_league_refunds`: one player, `start_league` → CANCELLED, `claim` refunds 10_000_000.
- [ ] **Step 2: run the tests and confirm they fail.**
  - `anchor build && cargo test -p perpathon --test checkpoints`
  - Expected: FAIL.
- [ ] **Step 3: implement the 3 instructions.**
  - Keep `run_checkpoint` within compute limits for 48 slots by computing equities once into a stack array.
  - Request 400k CU in the tests if the default is exceeded.
- [ ] **Step 4: run the tests and confirm they pass.**
  - `cargo test -p perpathon` (the whole suite). Expected: all PASS.
- [ ] **Step 5: commit**
  - `git commit -m "feat: checkpoints, finish, payouts and refunds"`

---

### Task 8: Spectator markets through CPI (replaces the spike instructions)

**Files:**
- Create: `programs/perpathon/src/instructions/{create_spectator_market.rs,resolve_spectator_market.rs}`, `programs/perpathon/tests/spectator.rs`
- Delete: `programs/perpathon/src/spike.rs`, `programs/perpathon/tests/spike_pm_amm.rs` (moving any useful helpers into `tests/common`)
- Modify: `programs/perpathon/src/lib.rs`

**Interfaces:**
- Consumes: Task 2's verdict and fixtures; League (Task 5); FINISHED/SURVIVOR (Task 7).
- Produces:
  - `create_spectator_market(slot: u8, market_id: u64, initial_price_bps: u16)`.
    - Accounts: `creator`(signer, must equal `league.creator`, otherwise `Unauthorized`), `league`(mut), `market_authority`(mut), the pm-AMM `initialize_market` accounts (`market, collateral_mint, yes_mint, no_mint, pm_vault, yes_metadata, no_metadata, token_metadata_program, system_program, token_program, rent`), `pm_amm_program`.
    - Requires LIVE, `slot < MAX_FEATURED`, the slot occupied (otherwise `NotFeatured`) and `spectator_market == default` (otherwise `MarketExists`).
    - `end_ts = league.end_ts()`. Name `format!("PRP{}-S{}", league_id, slot)`, within the name limit found in Task 2.
    - Stores the market pubkey in the slot.
  - `resolve_spectator_market(slot: u8)`. Accounts: `cranker`(signer), `league`, `market_authority`, `market`(mut, must equal the stored pubkey), `pm_amm_program`. Requires FINISHED. Side = Yes if the slot is SURVIVOR, else No.
  - **If Task 2 FAILED, replace both with these:**
    - `register_spectator_market(slot: u8, market: Pubkey)`, creator only, which stores the pubkey
    - `scripts/verify-resolution.ts <league>`, which prints the expected side per slot from league state next to each market's on-chain winning side, and exits 1 on any mismatch

- [ ] **Step 1: write the failing tests in `spectator.rs`.**
  - `survivor_market_resolves_yes_and_cut_market_no`:
    1. 4-player league; create markets for slots 0 and 1.
    2. A spectator deposits liquidity and buys YES on slot 0 with the pm-AMM client builder.
    3. Play so that slot 0 survives and slot 1 is cut.
    4. Warp past `end_ts`, then run `resolve_spectator_market(0)` and `(1)`.
    5. Assert winning sides Yes and No, and that the spectator's `claim_winnings` receives mUSDC.
  - `non_creator_cannot_create_market`: → `Unauthorized`.
  - `resolve_before_finish_fails`: → `NotFinished`.
  - `slot_eight_not_featured`: → `NotFeatured`.
- [ ] **Step 2: run the tests and confirm they fail.**
  - `anchor build && cargo test -p perpathon --test spectator`
  - Expected: FAIL.
- [ ] **Step 3: implement both instructions (or the fallback pair) and delete the spike files.**
- [ ] **Step 4: run the tests and confirm they pass.**
  - `cargo test -p perpathon`. Expected: the full suite PASSES.
- [ ] **Step 5: commit**
  - `git commit -m "feat: self-resolving pm-AMM spectator markets"`

---

### Task 9: Devnet deploy and end-to-end smoke run

**Files:**
- Create: `scripts/lib/client.ts` (shared loader for `config/devnet.json`, IDL, Program and keypair), `scripts/smoke.ts`, `scripts/faucet.ts`
- Modify: `config/devnet.json` (`perpathonProgramId`), `README.md` (program ID plus a "Run the smoke test" section)

**Interfaces:**
- Consumes: every instruction above, `config/devnet.json`, `target/idl/perpathon.json`.
- Produces:
  - `scripts/lib/client.ts` exports `loadConfig()`, `loadKeypair(path)`, `getProgram(connection, wallet)`, `leaguePda(creator, leagueId)`, `marketAuthorityPda(league)` and `priceAccounts()`. Plan 2's keeper and frontend reuse them.
  - A deployed program ID on devnet.

- [ ] **Step 1: deploy to devnet.**
  - `anchor build && anchor deploy --provider.cluster devnet` (WSL).
  - Write the program ID into `config/devnet.json`.
  - Check: `solana program show <id> -u d` shows the deployed program.
- [ ] **Step 2: write `scripts/faucet.ts <pubkey>`.** It POSTs to the PREDICT faucet and prints the mUSDC balance.
- [ ] **Step 3: write `scripts/smoke.ts`.**
  1. Create 3 player keypairs in `.keys/`, fund each with 0.05 SOL from the deployer, and call the faucet for each.
  2. Create a league: start in 90 s, interval 60 s, 2 checkpoints, budget 0.2 SOL.
  3. 3 joins, then wait, then `start_league`.
  4. Create spectator markets for slots 0 and 1, and deposit 50 mUSDC each.
  5. Each player trades (one long SOL, one short BTC, one idle).
  6. Trigger checkpoints when due.
  7. Claims, the creator fee, and settling both markets.
  - Print an explorer link for every transaction and a final summary table.
- [ ] **Step 4: run it.**
  - `npx tsx scripts/smoke.ts`
  - Expected: exit 0. The summary shows status FINISHED, the idle player CUT, ≥ 1 SURVIVOR paid, and both markets settled with the sides that league state implies.
- [ ] **Step 5: update the README and commit.**
  - Add the program ID and smoke-test instructions to the README.
  - `git add -A && git commit -m "feat: devnet deploy and end-to-end smoke script"`
