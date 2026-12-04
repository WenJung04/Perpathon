# Perpathon: Hackathon Design & Build Plan

## Context
- **Event:** Solana "Perps and Prediction Markets" hackathon. Submissions close **Tue 8 Dec 2026, 4:00pm ET**. It's now Fri 4 Dec, so we have about 4.5 working days. About 1,400 people are registered and about 95 have submitted.
- **Main track ($50K):** judges ask one question: *could this be a real product people will actually use?* They want a real user and problem, a working end-to-end demo, a reason it belongs on Solana, and quality of execution. Phoenix, Solflare and World are judging partners.
- **PREDICT/Spark pm-AMM bounty ($1K investment):** the pm-AMM must be core to the product. Traction counts most (real on-chain users, trades and volume). After that: why pm-AMM, narrative, depth of integration, works end-to-end, standalone potential.
- **Builder:** solo, some Rust/backend, first Solana project, Windows 11. The repo `c:\Perpathon` is empty (README only).
- **Goal (user, revised 4 Dec):** a podium on the main track. The pm-AMM bounty is a **bonus**: we stay eligible (the pm-AMM is core to the product), but we don't run a traction campaign.

## 1. Product

**One-liner:** *Perpathon is a survival marathon for perps traders on Solana. Everyone gets the same stack and can lose at most the buy-in, and the crowd bets on who survives. Every outcome is settled on-chain.*

**Problems it solves (from research):**
| Pain today | How Perpathon answers it |
|---|---|
| Wick liquidations wipe out a trader's whole margin | The most you can lose is a fixed buy-in |
| Competitions and leaderboards are won by the biggest wallets; points programs attract wash trading | Equal starting stacks mean skill beats capital, and ranking is by PnL, not volume |
| Prediction-market outcomes get disputed (UMA votes, company committees) | Spectator markets settle themselves from on-chain league state, with no vote and no admin |
| Long-tail markets are empty | The pm-AMM keeps per-player markets tradable without an order book |
| Beginners are scared of leverage | A game format, clear rules and a safe sandbox |

**Users:** (1) retail perps traders who want to win on skill; (2) beginners learning leverage with capped risk; (3) spectators and fans who bet on traders, esports-style; (4) later, communities, influencers and perp DEXs who run leagues to acquire users.

**Why Solana:** fast, cheap transactions for many small trades and checkpoint triggers; signed Pyth prices; composability with the pm-AMM, since our program calls it directly to create and settle markets; mobile wallets (Phantom, Solflare).

**Closest competitors and how we differ:**
- **Clash of Perps** gamifies real trading, but has no equal stacks and no spectator markets.
- **Defi App Battle Royale** and **Hyperliquid Last Man Standing** are one-off contests run by an exchange.
- **Pacifica Colosseum** is a battle royale on Pacifica.

We differ on four points: anyone can start a league, the rules are enforced on-chain, the maximum loss is capped, and spectator pm-AMM markets settle themselves.

**Business model (pitch):**
- The league creator takes a fee (default 5% of the pot).
- The league creator also earns the pm-AMM creator share of each spectator market (50% of its 2% swap fee). It accrues to the league's `market_authority` PDA, and the creator collects it with `sweep_market_authority`. In the leagues we run ourselves, that is us.
- Later: leagues as a service for perp DEXs, with real trades routed to Phoenix or Pacifica through their builder codes.

## 2. Game rules (MVP defaults, all configurable per league; these are my calls)
- **Collateral:** PREDICT's devnet mock USDC, mUSDC (mint `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`, 6 decimals). Its faucet (`POST https://pm-amm-devnet.vercel.app/api/faucet`) gives 1,000 per wallet per hour. The same token is used for buy-ins and spectator bets.
- **Buy-in and stack:** 10 mUSDC buys 10,000 chips, the same for every player. Minimum 2 players and maximum 48 per league. Registration closes at `start_ts`. If fewer than the minimum have joined, the league is cancelled and buy-ins are refunded.
- **Markets:** SOL-PERP, BTC-PERP and ETH-PERP, priced by Pyth. One net position per market. Max leverage 20x. Taker fee is 5 bps of notional, in chips. Each trade must fill at least 100 chips of notional; smaller trades are rejected.
- **Margin math:**
  - equity = cash + Σ size×(mark−entry)
  - notional = Σ |size|×mark
  - after a trade, notional must be ≤ equity × max leverage
  - a player is liquidatable when equity < notional × 5% (maintenance), or when equity ≤ 0
  - liquidation means elimination
- **Checkpoints:** 4 of them, at `start_ts + k×interval`. At each checkpoint:
  1. players are marked at the checkpoint price;
  2. liquidated players are already out;
  3. idle players are cut first (anti-camping). A player is active only if their trades in the stage add up to at least 10,000 chips of notional (1× the starting stack); a token trade does not count. The count restarts at zero every stage;
  4. then the bottom 25% by equity are cut (at least 1, at least 1 survivor kept, ties go to the earlier joiner).
  - **Sprint** = 10-minute interval (for demos and events). **Marathon** = 24-hour interval.
- **Finish:** after the last checkpoint, survivors split (pot − 5% creator fee) in proportion to final equity. Each player claims their own payout.
- **Spectator markets:**
  - For up to 8 featured players (default: the first 8 to join), the program creates a pm-AMM binary market: "Will @player survive to the finish?"
  - Each market closes at the league's end, starts at a price of 0.75^4 ≈ 32%, and is seeded with 50 mUSDC by the creator.
  - Once the league finishes, our program settles each market as YES or NO based on that player's status.

## 3. Architecture & tech stack

```
 Browser (Next.js, Phantom/Solflare)
   ├─ perpathon program (Anchor 1.0, devnet) ── CPI ──> Pyth Pro verifier (signed prices in each tx)
   │      └─ CPI ──> PREDICT pm-AMM (GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y)
   ├─ @pm-amm/sdk (spectators buy/sell YES/NO, claim)
   └─ PREDICT faucet API (mUSDC)
 Keeper (Node/TS, Railway or local): Pyth Pro price fetch, liquidation scan, checkpoint triggers, market create/settle
```

**On-chain program `perpathon`** (Rust, Anchor 1.0 via `avm`, crates `pyth-lazer-solana-contract` 0.10 for the Pyth Pro CPI and `pyth-lazer-protocol` 0.46 for its payload)
- `League` (zero-copy PDA `["league", creator, league_id]`):
  - params (buy-in, start time, interval, number of checkpoints, cut bps, max leverage, maintenance bps, creator fee bps, mint)
  - status (Registration / Live / Finished / Cancelled)
  - `next_checkpoint`, pot, `total_final_equity`
  - on-chain traction counters (`trade_count`, `volume_notional`)
  - `players: [PlayerSlot; 48]`, about 7 KB, which stays under the 10 KB limit for creating an account from a program
- `PlayerSlot`: owner, cash, `positions[3]{size, entry}`, status (Alive / Liquidated / Cut / Survivor), out-at-checkpoint, notional traded this stage, final equity, claimed, spectator market pubkey.
- The vault is an associated token account owned by the League PDA.
- `market_authority`: a separate PDA `["mkt_auth", league]` that holds no data. It signs as creator, payer and resolver for the pm-AMM calls. It also owns a mUSDC token account (its ATA, which clients create before the first swap), where pm-AMM pays the market creator's share of swap fees. The creator funds it with SOL at `create_league`: each market costs about 0.0392 SOL of rent, so 8 markets need about 0.32 SOL (8 × 0.0392 plus the PDA's own rent floor of about 0.0009 SOL). `sweep_market_authority` pays the creator the fees at any time, and the leftover SOL once the league is finished or cancelled. Markets still settle after that, because resolving needs no SOL.
- **Instructions:**
  - `create_league`, `join_league`, `trade(market, size_delta, price_message)`, `liquidate(slot, price_message)`
  - `run_checkpoint(price_message)`: anyone can trigger it once it's due; the last one finalizes the league
  - `claim()`: survivor payout, or refund when cancelled; `claim_creator_fee`
  - `create_spectator_market(slot, market_id)`: our program calls pm-AMM's `initialize_market`, signed by `market_authority`
  - `resolve_spectator_market(slot)`: our program calls pm-AMM's `resolve_market` with YES if the player survived, otherwise NO
  - `sweep_market_authority()`: creator only; pays the creator the `market_authority` PDA's fee balance (at any time) and its SOL (once the league is finished or cancelled)
  - The pm-AMM interface is generated with `declare_program!(pm_amm)` from `idls/pm_amm.json`.
- **Prices (Pyth Pro signed prices, rulings R30 and R33, 5 Dec):** Pyth's Hermes service (behind the push-oracle feed accounts used before) refuses our API key; Pyth Pro works with it.
  - Off chain, the keeper or a backend route fetches a signed update with `POST https://pyth-lazer.dourolabs.app/v1/latest_price` (feeds SOL = 6, BTC = 1, ETH = 2; properties `price` and `exponent`; format `solana`). The API key stays server-side; it never reaches a browser.
  - `trade`, `liquidate` and `run_checkpoint` take the update's `solana` bytes as their last argument, `price_message: Vec<u8>`. The instruction immediately before must be the ed25519 program's verification of that message, with all three offsets pointing into the program instruction's own data: the message starts `data.len() - message.len()` bytes in.
  - The program CPIs `verify_message` on the Pyth Pro program `pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt`. It passes the instruction's signer (writable; it pays Pro's fee, 1 lamport), the pinned storage `3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL`, the pinned treasury that storage names (devnet: `opsLibxVY7Vz5eYMmSfX8cLFCFVYTtH6fr6MiifMpA7`), the system program and the instructions sysvar. Pyth Pro checks that the ed25519 instruction verified exactly the bytes the program passed, located in this instruction, and that an unexpired trusted signer in its storage signed them. The program parses only the payload Pro returns.
  - `League.last_price_ts_us`, carved out of the reserved space (0 for leagues created before it), holds the newest price time the league has used. Every accepted price moves it to the later of the two.
  - Price-time rules per instruction (R33; any break is `StalePrice`). Every price may be at most 5 s ahead of the cluster clock, which can trail real time. Beyond that:
    - `trade`: at most 10 s old and at most 10 s behind `last_price_ts_us`, because a wallet approval takes seconds.
    - `liquidate`: at most 5 s old and never behind `last_price_ts_us`.
    - `run_checkpoint`: as `liquidate`, and timestamped at or after the checkpoint's deadline (`next_checkpoint_ts`), so the cut is marked at a price from after the stage closed.
  - What a caller can still choose: only among genuine Pro messages within these windows. A trader can use a price up to 10 s old and up to 10 s behind the league's newest. A cranker can use one at most 5 s old, never older than the league's newest price, and, for a checkpoint, never from before the deadline. A liquidation or checkpoint therefore cannot be marked in hindsight with an older price than the league has already used.
  - Feeds 6, 1 and 2 must all be present, each once, with a price and an exponent (`WrongPriceFeed`), and positive after normalising to e6 (`InvalidPrice`). A message with no verify instruction before it, or a payload that does not parse, is `InvalidPriceMessage`.
  - Compute, Pro verification included (LiteSVM): `trade` about 24k CU, `liquidate` about 22k, `run_checkpoint` with 48 players at most about 98k. All fit the 200k default, so clients need no compute budget instruction.
  - The push-oracle feed accounts and `pyth-solana-receiver-sdk` are gone.
  - **Fallback:** a price account written by our keeper, documented as a hackathon shortcut. This would need a program change.
- **Trading cut-off:** trades are rejected once `now ≥` the next checkpoint time, until the checkpoint has run.

**Keeper** (TypeScript, Node, `@anchor-lang/core` + `@solana/web3.js`)
- Every ~5 s: fetch a Pyth Pro update, simulate equities and trigger `liquidate`, trigger `run_checkpoint` when due, create spectator markets when a league goes live (plus a 50 mUSDC `deposit_liquidity` through the SDK), and settle markets after the finish.

**Frontend** (Next.js App Router + TypeScript + Tailwind, `@solana/wallet-adapter` with Phantom and Solflare, `@pm-amm/sdk`, `lightweight-charts`, live prices from a backend route that fetches Pyth Pro, since the key stays server-side)
- `/` lobby: live and upcoming leagues, "Create league" with Sprint/Marathon presets, a one-click "Get test USDC" faucet, and a devnet SOL faucet link.
- `/league/[id]`:
  - countdown to the next checkpoint, with the cut line shown
  - leaderboard (equity, status, live/out)
  - trade panel (long/short, size, leverage, liquidation price)
  - your positions
  - spectator tab (featured players' YES prices, buy/sell, claim)
  - finish screen with payouts and explorer links
- `/stats`: on-chain traction (leagues, players, trades, notional volume from the League counters, spectator volume from the pm-AMM vaults), each figure with an explorer link. This is the evidence for the bounty's traction criterion.
- Mobile-first layout, tested in Phantom's in-app browser.

**Client stack choice (my call):** `@solana/web3.js` v1 + `@anchor-lang/core` everywhere, because the pm-AMM SDK is built on them. Mixing in `@solana/kit` would cost time for no gain in 5 days.

**Infrastructure:**
- RPC: Helius free developer plan (a hackathon perk), with OrbitFlare as backup.
- Hosting: the frontend on Vercel; the keeper on Railway, or on the laptop during events.

**Dev environment on Windows:**
- Install WSL2 Ubuntu, then rustup, the Agave Solana CLI, `avm install` Anchor 1.0, Node 20+ with pnpm, and Surfpool.
- Get 5–10 devnet SOL early. Deploying the program and creating markets (about 0.05 SOL each) need it, and faucets are rate-limited: try faucet.solana.com with a GitHub login, plus the Helius and QuickNode faucets.

**Repo layout**
```
programs/perpathon/src/{lib.rs,state.rs,math.rs,errors.rs,instructions/*.rs}
idls/pm_amm.json            # vendored pm-AMM IDL (MIT) for declare_program!
tests/                      # LiteSVM unit + Surfpool integration
keeper/                     # TS keeper (fetches Pyth Pro prices)
app/                        # Next.js frontend
scripts/                    # seed-league, verify-resolution, stats
docs/superpowers/specs/2026-12-04-perpathon-design.md
README.md
```

## 4. Schedule (deadline Tue 8 Dec, 4:00pm ET; aim to submit by about 12:00 ET)

**Day 1, Fri 4 Dec: set up and remove the two big risks first**
- Set up WSL2 and the toolchain; get devnet SOL, a Pyth Hermes API key and Helius RPC.
- **Test A:** on Surfpool with pm-AMM cloned from devnet, a minimal program uses a data-less PDA to call `initialize_market`, then `deposit_liquidity` and `resolve_market`. If this fails, switch to having the keeper wallet create and settle markets, plus a public `verify-resolution` script.
- **Test B:** run Pyth's price pusher on devnet for SOL, BTC and ETH, and read the prices from a test instruction. If this fails, use Fallback A or B.
- Program skeleton: `create_league`, `join_league`, vault.

**Day 2, Sat 5 Dec: program core**
- `trade` with margin checks, `liquidate`, `run_checkpoint`, finalize, `claim` and cancel/refund, the spectator create/settle instructions, and the on-chain counters.
- LiteSVM tests for the maths.
- Deploy to devnet. Keeper v1.

**Day 3, Sun 6 Dec: frontend and first live run**
- Lobby, league page, trade panel, leaderboard, faucet, and spectator tab using `@pm-amm/sdk`.
- A full Sprint run end to end with 3 wallets.
- Evening: **Perpathon Sprint #1** with friends.

**Day 4, Mon 7 Dec: polish**
- Fix bugs from Sprint #1, mobile layout, Solflare check, `/stats` page.
- Sprint #2 with friends: the run we film for the demo video.

**Day 5, Tue 8 Dec (morning): ship**
- Record the video, write the README, make the slides, update `/stats` numbers, submit.
- The time until 4pm ET is buffer.

**Cut order if behind schedule** (drop from the top first):
1. Solflare-specific polish
2. the price chart
3. the `/stats` page
4. creating spectator markets from our program (fall back to the keeper creating them)

Never cut: the end-to-end league flow, spectator markets, and the devnet live runs.

## 5. Traction (bonus only, decided 4 Dec)
- **No marketing campaign.** Traction is just what the demo needs anyway: Sprint #1 (6 Dec) and Sprint #2 (7 Dec, filmed) with friends.
- Whatever those runs produce (wallets, trades, settled spectator markets, pm-AMM volume) goes in the submission as on-chain proof, with program IDs and explorer links. `/stats` shows it if time allows.
- **Keep onboarding to one click** (connect wallet, get test USDC, join), plus a share link on every league. These help the demo and real users, not just the bounty.

## 6. Submission & presentation
- **Submit all three links:**
  - the GitHub repo
  - the live demo (Vercel, devnet)
  - a **2:30 video**, unlisted on YouTube or Loom
- **Slides:** optional. Make 6 slides (Problem, Solution, How it works diagram, Why Solana & why pm-AMM, Traction, Roadmap/business), use them inside the video, and link the deck. The working product decides the score, and slides alone won't.
- **Video script:**
  - 0:00–0:20: the problem (wick liquidations, whale leaderboards, disputed outcomes)
  - 0:20–0:40: what Perpathon is
  - 0:40–2:00: live demo (faucet → join → leveraged trade → checkpoint cut happens live → a spectator buys YES on a player → finish → payouts plus the market settling itself, shown on the explorer)
  - 2:00–2:20: traction numbers and why Solana
  - 2:20–2:30: roadmap (real-USDC leagues on mainnet, routing to Phoenix/Pacifica, leagues as a service)
- **README:** problem and solution; how to play; architecture diagram; program IDs; how to run locally; a **"Why pm-AMM"** section; and **"Built during the hackathon"** (everything) and **"Open source used"** (pm-AMM under MIT, Pyth).
- **"Why pm-AMM" argument (bounty criterion 2):**
  - "Will this trader survive?" depends on equity that moves like a random walk. That is the Gaussian setting the pm-AMM was derived for.
  - Its liquidity, which shrinks as sqrt(T−t), matches how information arrives as checkpoints pass.
  - Order books would sit empty for markets on a single player.
  - LMSR loses LPs more money in markets that change over time.
  - Parimutuel pools give no live price.
- **Risk note for the pitch:** a version with real money would be framed as a skill contest, with geo-restrictions where needed. The MVP is devnet-only.

## 7. Risks & fallbacks
| Risk | Fallback |
|---|---|
| A PDA can't act as pm-AMM creator or resolver (unread handler checks, payer constraints) | The keeper wallet creates and settles markets; a public `verify-resolution` script proves each result from league state |
| No Pyth feeds on devnet, or no Hermes key (happened: Hermes refused the key) | Pyth Pro signed prices verified on chain (R30); if Pro fails too, a keeper-written price account |
| Running out of devnet SOL | Several faucets; keep the program small; fund the keeper wallet first |
| All trades lock the single League account | Fine at hackathon scale (48 players); note sharding per player as future work |
| Players camp in cash | Idle players (under 1× the stack of notional traded in the stage) are cut first; trades under 100 chips are rejected |
| A learning-curve blowup on day 1 | Strict cut order in §4; tests A and B come before any feature work |

## 8. Verification
- **Unit (LiteSVM, the Pyth Pro verifier and its storage dumped from devnet, prices signed by a test key added to the storage's trusted signers, plus one real Pyth message):**
  - long/short PnL, average entry and flips
  - margin rejection above 20x
  - liquidation threshold
  - checkpoint cut counts and ties, and idle players cut first
  - payouts add up to at most pot − fee; refund on cancel
- **Integration (Surfpool, cloning pm-AMM and mUSDC from devnet):** the full lifecycle with 3 wallets:
  1. create a league
  2. players join and trade
  3. trigger the checkpoints
  4. finish and claim
  5. spectator market: our program creates it, it gets traded, our program settles it, and the winnings are claimed
- **Devnet end to end:** run a Sprint through the UI in two browsers (Phantom and Solflare) and check every step on Solana Explorer. Check that the `/stats` numbers match on-chain accounts.
- **Mobile:** play a full Sprint from Phantom's in-app browser.

## 9. Decisions
- **User decided:**
  - Concept: survival league plus spectator bets
  - Solo builder with some Rust
  - Goal: main track; pm-AMM bounty as a bonus with no traction push (revised 4 Dec)
  - Approach: game rules enforced on-chain
- **My calls (open to change):**
  - all game parameters in §2
  - a single zero-copy League account with at most 48 players
  - mUSDC as collateral
  - web3.js v1 + `@anchor-lang/core` as the client stack
  - Pyth price pusher as the primary price source (replaced on 5 Dec by Pyth Pro signed prices verified on chain, ruling R30)
  - at most 8 featured spectator markets
  - Vercel and Railway for hosting
  - WSL2 for development
  - the 6-slide deck kept optional
- Test A (4 Dec): PASS — in LiteSVM, against pm-AMM and Metaplex dumped from devnet, the data-less `spike_auth` PDA created a pm-AMM market by CPI to `initialize_market` (as authority and rent payer) and resolved it YES by CPI to `resolve_market`; a random signer is rejected (`Unauthorized`, 6008). Name: no limit hit at 9 chars (`PRP-SPIKE`); pm-AMM allows 1–64 bytes, and the YES/NO metadata names (`YES - <name>`) are cut at 32 bytes. CU: create 141,092; resolve 13,675; the first `deposit_liquidity` about 625k, over the 200k default, so the keeper must set a CU limit. Caveats: pm-AMM requires `end_ts > now + 300` (`InvalidDuration`, 6012; the plan's `now + 100` failed), so a spectator market can only be created more than 5 min before league end; `Market.winning_side` is stored as 1 = Yes, 2 = No (0 = unresolved); pm-AMM has no on-chain IDL, so `idls/pm_amm.json` is vendored from GitHub. Task 8 uses the CPI path.

## 10. Status
- Design approved on 4 Dec 2026. The task-level implementation plan lives in `docs/superpowers/plans/`.

## Sources
[Solana Compass: perps volume](https://solanacompass.com/news/solana-perp-platforms-cross-108-trillion-in-cumulative-volume-second-globally) · [State of Solana Perps 2026](https://builtonbulk.xyz/state-of-solana-perps-2026/) · [SolanaFloor: Pacifica](https://solanafloor.com/news/pacifica-leads-solana-perps-volume-flawed-metric) · [Kalshi on Solana](https://news.kalshi.com/p/kalshi-solana-tokenized-predictions) · [Phoenix perps](https://coinfomania.com/solana-phoenix-perpetuals-launch/) · [Pacifica builder program](https://pacifica.gitbook.io/docs/programs/builder-program) · [pm-AMM repo](https://github.com/sparkfun-labs/pm-amm) · [Dune: fast markets](https://dune.com/blog/polymarket-fast-markets) · [UMA disputes](https://crypto.news/how-prediction-markets-resolve-uma-optimistic-oracle/) · [Wick liquidations](https://github.com/oxelmour/airbag/issues/1) · [Clash of Perps](https://x.com/xaitoshi_/status/2053757589784027569) · [Defi App Battle Royale](https://docs.defi.app/knowledge-base/reference/past-events/battle-royale) · [Colosseum Frontier winners](https://blog.colosseum.com/announcing-the-winners-of-the-solana-frontier-hackathon/) · [Pyth on Solana](https://docs.pyth.network/price-feeds/use-real-time-data/solana) · [Solana tooling 2026](https://docs.chainstack.com/docs/solana-tooling)
