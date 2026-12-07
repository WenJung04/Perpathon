# Perpathon architecture

How the system works, end to end. Checked against the code on 7 Dec 2026 (program `2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq` on devnet). The diagrams are [Mermaid](https://mermaid.js.org/) text: GitHub draws them, and you can edit them in place or preview them at mermaid.live.

For setup and deployment see [DEVELOPING.md](DEVELOPING.md). For the original design reasoning see [the design spec](superpowers/specs/2026-12-04-perpathon-design.md).

## 1. The idea in one paragraph

A **race** (a league) is a fixed-length perps game on Solana. Everyone pays the same buy-in and gets the same 10,000 chips. They trade SOL, BTC and ETH perps with leverage. At each **checkpoint** the idle runners and the bottom quarter of the active runners are cut, and liquidated runners are out. After the last checkpoint, the survivors split the pot by final chips. Spectators bet on who survives in **prediction markets** that the program creates and settles itself, on PREDICT's pm-AMM. Every rule is enforced by the program, and prices are Pyth Pro signed prices verified on chain.

## 2. System overview

```mermaid
flowchart TB
  classDef site fill:#e6edff,stroke:#4a6fd8,color:#111
  classDef chain fill:#fff1c9,stroke:#b8901a,color:#111
  classDef outside fill:#f0f0f0,stroke:#888,color:#111

  UI["Browser (Next.js, no database)<br/>lobby, race page, trade ticket, bet dialog"]:::site
  W["Wallet<br/>Phantom or Solflare"]:::site
  API["Next.js server on Vercel<br/>/api/price, /api/rpc (allowlisted),<br/>/api/history, /api/faucet"]:::site
  PYTH["Pyth Pro API"]:::outside
  RPC["RPC provider"]:::outside
  K["Keeper (TypeScript)"]:::outside
  DEV(["Solana devnet"]):::chain
  PROG["perpathon program"]:::chain
  PM["pm-AMM program"]:::chain
  PV["Pyth Pro verifier"]:::chain

  UI --> W
  UI -->|"prices, candles, chain reads, faucet"| API
  API -->|"signed price, candles"| PYTH
  API --> RPC
  RPC -->|"reads"| DEV
  W -->|"signed transactions"| DEV
  K -->|"cranks races, makes and seeds markets"| DEV
  DEV --> PROG
  DEV -->|"bets swap on pm-AMM directly"| PM
  PROG -->|"CPI: create and resolve markets"| PM
  PROG -->|"CPI: verify_message"| PV
```

| Part | What it is | Where |
| --- | --- | --- |
| **Program** | Rust, Anchor. All rules and all money. | `programs/perpathon/src` |
| **Client package** | TypeScript: account decoding, instruction builders, PDAs, the ed25519 helper, pm-AMM glue. | `packages/client/src` |
| **Website** | Next.js. Reads the chain through the relay, signs with the user's wallet. No database. | `app/` |
| **Server routes** | `/api/price` (Pyth Pro key stays here), `/api/rpc` (allowlisted relay), `/api/history` (candles), `/api/faucet` (test mUSDC). | `app/app/api` |
| **Keeper** | Node script that keeps races moving. A convenience, not an authority. | `scripts/keeper.ts` |

## 3. Race lifecycle

```mermaid
stateDiagram-v2
  direction LR
  state "LIVE (run_checkpoint ends each stage)" as LIVE
  [*] --> REGISTRATION: create_league
  REGISTRATION --> LIVE: start_league (start time passed, 2 or more players)
  REGISTRATION --> CANCELLED: start_league (fewer than 2 players)
  LIVE --> FINISHED: last run_checkpoint
  FINISHED --> [*]: claim, claim_creator_fee, resolve_spectator_market
  CANCELLED --> [*]: claim refunds the buy-in
```

A player slot has its own status: `ALIVE`, then `LIQUIDATED` (margin call), `CUT` (checkpoint) or `SURVIVOR` (alive when the race finished). Only survivors are paid.

## 4. Who can do what

| Instruction | Who may call it | When | What it does |
| --- | --- | --- | --- |
| `create_league` | anyone (becomes the creator) | any time | Creates the league account and its vault, and may fund the market authority with SOL for spectator markets. |
| `join_league` | any wallet, once each | registration, before the start time, while a slot is free | Takes the buy-in into the vault, seats the player with 10,000 chips. |
| `start_league` | **anyone** | after the start time | 2 or more players: goes LIVE. Fewer: CANCELLED. |
| `trade` | the player | LIVE, before the stage closes | Fills a signed size at the Pyth mark, after margin checks. |
| `liquidate` | **anyone** | LIVE, even after the stage ends | Eliminates a player below maintenance margin. |
| `run_checkpoint` | **anyone** | once a stage is over | Liquidates, cuts, starts the next stage or finishes the race. |
| `claim` | the player | FINISHED or CANCELLED | Pays a survivor's share, or refunds the buy-in of a cancelled race. Players who were liquidated or cut are owed nothing. |
| `claim_creator_fee` | the creator | FINISHED | Pays the creator's fee from the pot. |
| `create_spectator_market` | the creator | registration or live | Makes the pm-AMM survival market for a featured runner. |
| `resolve_spectator_market` | **anyone** | race FINISHED or CANCELLED, and pm-AMM's market end time passed | Settles that market from league state alone. |
| `sweep_market_authority` | the creator | fees any time, leftover SOL once the race is over | Pays out what the market authority holds. |

The four bold rows are permissionless on purpose: if the keeper is down, anyone can press the same buttons on the race page.

## 5. Accounts and where the money is

- **`League`**: one zero-copy account per race, seeds `["league", creator, league_id_le]`. It holds the rules (buy-in, interval, cut share, max leverage, maintenance margin, creator fee), the counters, the pot, and **all 48 `PlayerSlot`s** in one array. Exactly 7,320 bytes (a 160-byte and a 248-byte header plus 48 slots of 144 bytes), plus Anchor's 8-byte tag. One account means a checkpoint can rank and cut every player in a single instruction.
- **`PlayerSlot`**: owner, free chips (`cash`), one `Position { size, entry }` per market (SOL, BTC, ETH), the traded notional of the current stage, status, final equity, claimed flag, join order, and the pm-AMM market for that player (if any).
- **Vault**: the league PDA's associated token account. It holds the pot. Only a CPI signed with the league's seeds can move funds, and only an amount the league owes.
- **Market authority**: a data-less PDA `["mkt_auth", league]`. It signs as the authority of every pm-AMM survival market (so only this program can settle them), pays their rent from a SOL budget the creator funded, and collects pm-AMM creator fees.
- **Numbers**: prices and chips are fixed point with 6 decimals (e6). A position size is in base units e6, positive for long and negative for short.

## 6. A trade: prices are signed, verified on chain

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as Next.js server
  participant Y as Pyth Pro API
  participant W as Wallet
  participant P as perpathon program
  participant V as Pyth Pro verifier
  B->>S: GET /api/price
  S->>Y: latest signed update, the API key stays on the server
  Y-->>S: signed message for SOL, BTC and ETH
  S-->>B: the message and its marks
  B->>W: transaction with an ed25519 verify instruction then trade
  W-->>B: signature
  B->>P: trade with market, size_delta and price_message
  P->>V: CPI verify_message
  V-->>P: signed payload, signer is trusted
  Note over P: check age, lag and clock skew, then margin and leverage, then fill at the mark
```

- The transaction must carry an **ed25519 program instruction immediately before** `trade`, verifying the signature over the same bytes that are inside the `trade` instruction's data. The program then CPIs the Pyth Pro verifier's `verify_message`, which checks that the signer is trusted and unexpired, and parses **only the payload it returns** (`price.rs`).
- **Timing rules** (so nobody can mark a price in hindsight): a trade may use a price up to 10 s old and up to 10 s behind the newest price the league has used. A liquidation or a checkpoint (a "crank") needs a price at most 5 s old and never behind the league's newest. A checkpoint's price must also be from its deadline on. Any price may be at most 5 s ahead of the cluster clock.
- **The fill**: realised PnL and the taker fee (5 bps of traded notional) settle in cash. A trade must be at least 100 chips of notional, the player must stay within the league's max leverage (or not increase notional), and a player who is already liquidatable has to be liquidated, not trade.
- **Active runner**: trading 10,000 chips of notional in a stage (1x the starting stack) counts as active at that stage's checkpoint.
- **Liquidation**: equity is cash plus unrealised PnL. A player is liquidatable when equity is not positive, or `equity x 10,000 < notional x maint_bps`. They are out: positions closed, chips set to zero. Anyone may liquidate, and may still do so after a stage has closed until its checkpoint runs.
- **Price feeds**: Pyth Pro feed ids 6 (SOL/USD), 1 (BTC/USD) and 2 (ETH/USD). The transaction's signer pays Pyth Pro's small verification fee.

## 7. A checkpoint

```mermaid
sequenceDiagram
  participant K as Keeper or anyone
  participant P as perpathon program
  K->>P: run_checkpoint with a price from the deadline on
  Note over P: price at most 5 s old, never behind the league's newest
  P->>P: 1 liquidate players below maintenance margin
  P->>P: 2 rank the rest by equity, select_cuts picks the idle and the bottom of the active
  P->>P: 3 cut players are out (their stack is recorded for display only), survivors reset their stage volume
  P->>P: 4 next stage starts now, or the race finishes after the last checkpoint
```

- **Who is cut**: every idle player, plus the bottom `ceil(n x cut_bps / 10,000)` of the active players by equity (at least one, never all; ties go to the later joiner). If nobody is active, only the best equity survives. A lone player is never cut.
- **Late cranks never shorten a stage**: the next stage runs a full interval from the moment the checkpoint actually ran. A late keeper delays the race, it cannot idle-cut everyone.
- **The end**: after the last checkpoint every player still alive becomes a `SURVIVOR` with their final equity (positions closed at the final marks), and the race is `FINISHED`. The sum of the survivors' final equity is stored for the payout.
- **Payout** (`claim`): the pot minus the creator fee is split among **survivors only**, in proportion to final equity, rounded down. If nobody survived, every joined player gets an equal share. If the race was cancelled, everyone gets their buy-in back. A claim is recorded before the transfer (a failed transfer reverts it), so nothing can be claimed twice, and the rounding dust (under one base unit per claimant) stays in the vault.

## 8. Spectator markets: bet on who survives

```mermaid
sequenceDiagram
  participant C as Creator or keeper
  participant P as perpathon program
  participant M as pm-AMM program
  participant U as Spectator
  participant A as Anyone
  C->>P: create_spectator_market with slot, market id and start price
  P->>M: CPI initialize_market, signed by the market authority PDA
  C->>M: seed liquidity, the keeper puts 50 mUSDC in
  U->>M: swap YES or NO directly, perpathon is not involved
  Note over P,M: the race ends and the market's end time passes
  A->>P: resolve_spectator_market for the slot
  P->>M: CPI resolve, YES if the runner survived, otherwise NO
  U->>M: winning tokens are redeemed on pm-AMM
```

- **Only the first 8 runners** (slots 0 to 7) can have a market, one each, and only while that runner is alive and the race is in registration or live. The market ends at the league's scheduled end (more than 5 minutes ahead, pm-AMM's minimum) and uses the league's own token, so bets use the buy-in currency. It is named `PRP{league id}-S{slot}`.
- **Opening price**: the keeper opens a market at the odds of surviving every cut by luck alone, `(1 - cut share) ^ checkpoints`, kept between 10% and 90%.
- **No oracle, no vote, no admin**: the market authority PDA is the only resolver pm-AMM accepts, and this program only signs a resolution that the league state dictates: YES if the runner is a survivor of a FINISHED race, otherwise NO (a cancelled race settles NO, nobody survived to the finish). pm-AMM itself also refuses to settle a market before its end time.
- **Why this is separate from the perps**: spectators trade directly against pm-AMM. The perpathon program is only involved in creating and settling.

## 9. The keeper

A Node script (`scripts/keeper.ts`) that loops every 3 seconds (backing off to at most a minute after failures). It reads the chain and decides what to send with a pure planning function (`plan` in `scripts/lib/keeper-steps.ts`, tested without a network).

| Race status | What the keeper does | Who may do it |
| --- | --- | --- |
| REGISTRATION | Starts the race once its start time has passed. Before the start, makes a survival market for each of the first 8 joiners (opening at the "survive every cut by luck" odds) and seeds each with 50 mUSDC, after creating the token accounts swaps need. | start: anyone. Markets: the creator's wallet. |
| LIVE | Liquidates runners below maintenance between checkpoints (up to 8 per pass, each with a fresh price). At the checkpoint deadline, runs the checkpoint with a price from the deadline on, which also liquidates by itself. Seeds any market still empty. | anyone, except market seeding |
| FINISHED or CANCELLED | Settles each market once its end time has passed, then takes the 50 mUSDC seed of each market back (it claims what its liquidity position accrued, then turns the winning side into mUSDC; pm-AMM refuses a plain withdrawal once a market has settled), then claims the creator fee (FINISHED only), then sweeps the market authority. The sweep waits until no market is left to settle, because swap fees keep arriving until a market ends. | settling: anyone. Seed, fee and sweep: the creator. |

It does not send anything without `--send`; by default it only prints what it would do. When the keeper wallet is not a league's creator it skips the creator-only steps. It is a convenience, not an authority: the race page's crank bar offers the permissionless actions to anyone, and the creator can make markets from the website.

## 10. The website

- It reads league accounts straight from the chain through `/api/rpc`, a relay that forwards only the few read methods and the Perpathon transactions the app sends, with their parameters checked and per-address and global rate limits (`app/lib/server/rpc-relay.ts`). The RPC provider's key and the Pyth key never reach the browser.
- One shared price store feeds every price on a screen (header strip, chart heading, trade ticket), so a screen never shows two different prices for one coin.
- Trades are sent with `sendPriced` (`app/lib/tx.ts`), which fetches a fresh signed price for the transaction instead of reusing the display price.
- Wallets: Phantom and Solflare adapters, plus any Wallet Standard wallet that announces itself.
- Charts use TradingView's open-source lightweight-charts, with candles from `/api/history`.

## 11. Trust and security model

- **No admin over outcomes.** No instruction lets anyone, the creator included, override a result or a market. Eliminations come from margin and cut rules, payouts from final equity, market settlement from league state.
- **Funds**: the pot sits in a vault owned by the league PDA. Payments are recorded before transfer, floor rounding leaves dust in the vault, and survivors can never be paid more than the distributable pot.
- **Prices**: signed by Pyth Pro's trusted signers, verified on chain with the same-bytes check, and bound by age, lag and skew windows, so a stale or hindsight price is rejected.
- **Permissionless progress**: starting, liquidating, checkpointing and resolving need no special wallet.
- **Keys**: the Pyth key and the RPC provider key live only in server environment variables.

## 12. Known limitations

- **Devnet and play money.** mUSDC is PREDICT's mock token. The program is upgradeable and the deploy wallet holds the upgrade authority. A mainnet version would freeze it or put it under a multisig, and be framed as a skill contest.
- **Three markets only.** The program is built around SOL, BTC and ETH: `NUM_MARKETS` is a constant used by the fixed-size position arrays, so adding a market means a new program and new races.
- **A price outage stops the race.** Trades, liquidations and checkpoints all need a fresh signed price. If the price service is down, the race waits (it is delayed, not shortened).
- **Market creation is creator-only**, so a creator who never makes markets leaves a race without spectator bets.
- **Thin survival-market liquidity.** The keeper seeds 50 mUSDC per market. A bet that is large against that depth moves the price a lot.
- **pm-AMM is an external dependency** (PREDICT's program). Metadata for the mUSDC mint can only be set by PREDICT.

## 13. Where to look in the code

| To understand | Read |
| --- | --- |
| The rules and limits | `programs/perpathon/src/constants.rs` |
| Accounts and slot states | `programs/perpathon/src/state.rs` |
| PnL, equity, liquidation, who is cut, payouts | `programs/perpathon/src/math.rs` |
| Price verification | `programs/perpathon/src/price.rs` |
| One instruction | `programs/perpathon/src/instructions/<name>.rs` |
| Program tests | `programs/perpathon/tests/` (lifecycle, trading, checkpoints, prices, spectator) |
| Client and PDAs | `packages/client/src` |
| The keeper | `scripts/keeper.ts`, `scripts/lib/keeper-steps.ts` |
| A scripted crowded race | `scripts/crowd.ts` |
| The site's server routes | `app/app/api/*/route.ts` |
