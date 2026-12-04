# Plan 1 (on-chain program): rulings made during execution

Each ruling: what was decided, why, and what it costs if it turns out wrong. The user's own decisions are marked **(user)**.

## Game rules and parameters
- **R1:** the leverage/maintenance check is `maint_bps × max_leverage ≤ 10,000`. Why: so the spec defaults (20x, 5%) are valid. Cost: none (R35 tunes the presets).
- **R14:** `start_league` has its own errors (`TooEarly`, `AlreadyStarted`), appended to the error enum so existing codes never change.
- **R18:** if everyone is out at the finish, every joined player can claim an equal share of the pot (minus the fee). Why: funds must never be stuck. Cost: one extra claim branch.
- **R19:** each stage lasts a full interval from when the previous checkpoint actually ran. Why: a late keeper delays the race instead of eliminating idle-by-necessity players. Cost: a race can run longer than advertised if the keeper lags.
- **R23:** each trade is at least 100 chips, and a player counts as "active" once they trade 10,000 chips (one full stack) in a stage. Why: otherwise a free dust trade beats the anti-camping rule. Cost: a game-feel change you may retune; a one-trade close of a tiny position needs add-then-close.
- **R35:** the website's race presets use 2.5% maintenance at 20x. Why: at 5%, a 19x position is liquidated by a 0.28% move; at 2.5% it takes about 2.8%. Cost: you retune the preset (it's a per-race setting).

## Spectator markets (pm-AMM)
- Test A passed: our program creates and settles pm-AMM markets itself through a PDA. Nobody else can settle them, which a test proves (pm-AMM error 6008).
- **R12:** markets can be opened during registration as well as live, so spectators can bet before the start, and pm-AMM's "ends at least 5 minutes out" rule is easy to meet.
- **R20:** a cancelled race settles all its markets as NO. Why: no stranded spectator funds. Cost: YES buyers on a cancelled race lose.
- **R24:** a creator-only `sweep_market_authority` collects the market fee income (the 1% pm-AMM creator share) and leftover SOL after the finish.
- **Final-review I3:** markets can only be opened on players who are still in.

## Prices (oracle)
- **R22:** pinned Pyth push-oracle accounts. Later replaced by R30.
- **(user)** Switch to Pyth Pro signed prices, because Pyth's Hermes service refuses the key (429). Pyth Pro works and the trial runs about 86 days, well past judging.
- **R30:** the program verifies Pyth Pro messages by CPI to Pyth's devnet verifier (program `pytd2yyk…`, storage `3rdJbq…`, treasury `opsLibx…`; the docs' treasury `Gx4MB…` is mainnet). The push-oracle path is removed.
- **R33:** price windows per action:
  - trades: ≤ 10 s old
  - liquidations and checkpoints: ≤ 5 s old and never older than a price the race has already used
  - checkpoints: the price must also come from after the deadline

  Why: no hindsight liquidations and no cherry-picked cut prices, while wallet approval delays don't break trades. Cost: a trader keeps a ≤ 10 s look-back. Bounded by the 5 bps fees on each side.
- **R28:** the Pyth key is server-side only: never in the browser, logs or git.

## Build, test and deploy
- **R7 / R9:** your C: drive is mounted root-owned inside Ubuntu, so builds output to `~/perpathon-target` through `scripts/build.sh` / `scripts/test.sh`. Cost: an extra script layer; it goes away if WSL is restarted and the mount becomes user-owned.
- **R31:** devnet only accepts SBPFv3 programs, so we use the Agave 4.4.2 CLI (which you installed) and upgraded the test tool to LiteSVM 0.16 with Rust 1.100.1. The tests run on the exact program file deployed.
- **R27:** deploy before prices worked, since the deploy doesn't depend on them.
- Deployed: `2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq`. Upgraded with Pyth Pro. The on-chain bytes match the tested build.

## Process
- **(user)** The pm-AMM bounty is a bonus only: no traction campaign.
- **R10 / R32 / R34:** script reviews were folded into the task that rewrote those scripts. The client-package split moved into Plan 2, Task 1.
- **R21:** the whole-program review ran before the deploy, so its fixes didn't need a paid upgrade.

## Known deferred items (not blocking the demo)
- the treasury address is devnet-only (a cargo feature is needed before any mainnet build)
- an optional post-CPI fee cap
- a few test-coverage gaps (math edge cases, join-constraint negatives)
- a real devnet liquidation not yet exercised (only the refusal)
- plain RPC reads in the smoke script aren't retried (its phases are resumable)
