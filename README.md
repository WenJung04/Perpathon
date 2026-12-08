# Perpathon

**A survival marathon for perps traders, with a betting market on every runner. Think "Squid Game for leverage", settled on Solana.**

Everyone buys in with 10 mUSDC and gets the same 10,000 chips. You can trade SOL, BTC and ETH perps at up to 20x, and the most you can lose is your buy-in. Idle runners are cut first, then the bottom 25% at every checkpoint. Survivors split the pot. Meanwhile spectators bet on who survives, in prediction markets that the program creates and settles by itself from the league's own state: no oracle vote, no admin.

| | |
| --- | --- |
| Live site (devnet, play money) | <https://perpathon.vercel.app> |
| Demo video | <https://youtu.be/9IAOceq9GSU> |
| Technical video | <https://youtu.be/CuuGgdSgdJY> |
| Program on Solana Explorer | [`2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq`](https://explorer.solana.com/address/2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq?cluster=devnet) |
| A settled race, with its resolved markets | Sprint 6110, a full-size test race: league [`84z22YJSxqwDrqTZdSukz77woXNty4XWQ47WVeXEV7WQ`](https://explorer.solana.com/address/84z22YJSxqwDrqTZdSukz77woXNty4XWQ47WVeXEV7WQ?cluster=devnet) ([on the site](https://perpathon.vercel.app/league/84z22YJSxqwDrqTZdSukz77woXNty4XWQ47WVeXEV7WQ)). Survival markets the program resolved: [`56d38e3a…QibKY`](https://explorer.solana.com/address/56d38e3aicVh61DLoh1rcZqnZrVTypNhBxFGRo8QibKY?cluster=devnet) and [`HPZiHNxS…xvE`](https://explorer.solana.com/address/HPZiHNxSpsh3hmiELZg3ZAu1SG8LRM1bkVzXLszi6xvE?cluster=devnet) (survivors), [`D7gd3ESR…hxo3s`](https://explorer.solana.com/address/D7gd3ESRRNhr4NL8YfXgFcuRrMM2tFhjKjSJgidhxo3s?cluster=devnet) (a runner who was cut) |
| Stats of everything that ran | `/stats` on the live site |
| Run it yourself | [docs/DEVELOPING.md](docs/DEVELOPING.md) |

**Try it during judging:** a script opens a new race about every hour, with 15 minutes to join and then three 15-minute stages. Use a devnet wallet with a little SOL, press Get mUSDC, and join. Four runners in each of these races are our own bots, so they are not users.

## The problem

- **Leverage punishes beginners.** One wick can wipe out a whole margin account, so most people never learn to trade it.
- **Trading contests are won by wallet size.** Leaderboards reward the biggest bankroll or the most volume, and points programs invite wash trading.
- **Prediction markets get disputed.** Outcomes are settled by a vote (UMA) or a company committee, and long-tail markets on a single person have no liquidity at all.

## What Perpathon does about it

| Pain today | Perpathon |
| --- | --- |
| Wick liquidations take the whole margin | The maximum loss is a fixed buy-in. A liquidated runner is simply out. |
| Whales win leaderboards | Equal stacks. Ranking is by equity, not volume, so skill beats capital. |
| Disputed outcomes | The program settles each survival market from the league state. No vote, no admin. |
| Empty long-tail markets | pm-AMM markets are always tradable without an order book. |
| Leverage is scary | A game with clear rules and a safe sandbox. |

**Who it is for:** retail traders who want to win on skill, beginners learning leverage at capped risk, and spectators who want to bet on traders the way esports fans bet on players. Later: communities and perp DEXs running leagues to acquire users.

## How a race works

1. **Create or join.** Anyone creates a race on the website (a **Sprint** has 4 checkpoints 10 minutes apart, a **Marathon** has them 24 hours apart). Joining costs 10 mUSDC for 10,000 chips. A race needs 2 to 48 runners; with fewer it is cancelled and everyone is refunded.
2. **Trade.** SOL, BTC and ETH perps, long or short, up to 20x of your equity, 5 bps taker fee. A runner is liquidated (and out) when equity falls under 5% of notional.
3. **Checkpoints.** At each one: liquidated runners are already out; runners who traded less than 10,000 chips of notional in the stage are cut first; then the bottom 25% by equity are cut (at least one, never the last survivor).
4. **Finish.** After the last checkpoint the survivors split the pot, less the creator's 5%, in proportion to final equity. Each runner claims their own payout.
5. **Bet.** For the first 8 runners to join, the program opens a pm-AMM market "Will this runner survive?" at a starting price of 0.75^checkpoints (about 32% YES for 4 checkpoints). Anyone can buy YES or NO. When the race ends the program settles the market from that runner's status.

Anyone can start a race, run a checkpoint, liquidate a runner or settle a market once it is due; none of it needs the creator or us.

## Why Solana

- **A signed price in every transaction.** Each trade, liquidation and checkpoint carries a Pyth Pro signed price. An ed25519 instruction placed right before ours proves the signature, and our program has the Pyth Pro program check it in the same transaction. Those transactions use about 22k to 98k compute units and a base fee of about 10,000 lamports, so a race of dozens of small trades is cheap.
- **Composability.** Our program is the creator and resolver of pm-AMM markets. It signs for them through a data-less PDA and calls pm-AMM by CPI, so the markets exist and settle with no human in the loop.
- **Mobile wallets.** Phantom and Solflare are supported and the layout is built for a phone, so a spectator can bet from where they are.

## Why pm-AMM

- "Will this runner survive?" depends on equity that moves like a random walk, which is the setting pm-AMM was derived for.
- Its liquidity shrinks as the square root of the time left, which matches how information arrives as checkpoints pass: an early bet moves the price little, a late one a lot.
- An order book would sit empty for a market on one person. LMSR loses liquidity providers more money in markets that change over time. A parimutuel pool gives no live price.
- Depth of integration: our program calls pm-AMM's `initialize_market` and `resolve_market` as the market's creator and resolver. The pm-AMM program is untouched; we vendor its IDL (`idls/pm_amm.json`, MIT).

## Architecture

```mermaid
flowchart LR
  B[Browser: Next.js, Phantom or Solflare] -->|signed trades, bets| P[perpathon program]
  B -->|swaps| M[pm-AMM program]
  P -->|CPI: create and resolve markets| M
  P -->|CPI: verify price| Y[Pyth Pro verifier]
  B -->|/api/price| S[Next.js server: holds the Pyth key]
  B -->|/api/rpc, allowlisted| S
  S --> R[RPC provider]
  K[Keeper: TypeScript, runs at events] -->|cranks, creates markets| P
```

- **Program** (Rust, Anchor): one zero-copy `League` account per race, up to 48 runners. 11 instructions: `create_league`, `join_league`, `start_league`, `trade`, `liquidate`, `run_checkpoint`, `claim`, `claim_creator_fee`, `create_spectator_market`, `resolve_spectator_market`, `sweep_market_authority`.
- **Website:** reads the chain straight from the browser and keeps no database. The Pyth key and the RPC provider's key stay on the server; the browser reaches the chain through an allowlisted relay at `/api/rpc`.
- **Keeper:** a Node script that starts races, runs checkpoints, liquidates and makes the survival markets (only the creator wallet can make those). It is a convenience, not an authority: it can be replaced by anyone pressing the buttons on the race page.

| | Devnet address |
| --- | --- |
| Perpathon | `2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq` |
| pm-AMM | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` |
| mUSDC (PREDICT's mock USDC) | `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` |
| Pyth Pro verifier | `pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt` |

## Integrity and known limitations

We would rather you read these here than find them. Everything runs on devnet with play money, so none of it costs anyone anything yet; each item says what a real-money version would need.

- **Betting on yourself.** A runner can buy NO on their own market and then go idle to get cut. Spectators swap directly against pm-AMM, not through our program, so the program cannot refuse a runner's own wallet. What limits it: the profit is bounded by the market's depth (50 mUSDC of seed liquidity, 2% swap fee) against a forfeited 10 mUSDC buy-in. A real-money version would hide the bet box for the runner's wallet in the UI, cap bets per wallet, seed deeper and flag wallets that fund each other.
- **Many wallets (sybil).** The mUSDC faucet gives 1,000 per wallet per hour, so one person can fill a race with their own wallets. Ranking is by equity, not volume, so extra wallets do not earn volume rewards, but they do inflate player counts: the evidence below excludes our own bots and says so.
- **The 10-second price window.** A trade may use a genuine Pyth Pro price up to 10 s old (and no more than 10 s behind the newest price the league has used), because a wallet approval takes seconds. A trader can therefore choose among a few seconds of real prices. Liquidations and checkpoints are stricter: at most 5 s old, never older than the league's newest price, and a checkpoint price must be stamped after its deadline. The program never trusts a price it cannot verify.
- **Simulated fills.** Trades fill at the signed Pyth mark with a 5 bps fee: no order book, slippage or funding. That is what makes equal stacks and a skill contest possible, and the roadmap routes real orders to a perp DEX.
- **Thin markets.** Each market opens with 50 mUSDC and pm-AMM's liquidity shrinks toward the end, so a large late bet moves the price a lot and the last seconds can refuse a bet ("the price moved"). The bet dialog quotes the tokens and the price before you confirm, but it does not yet warn about price impact. Only the first 8 runners get a market.
- **The keeper.** Only the creator wallet can make survival markets and claim the creator fee, so a race made by a wallet with no keeper running has no markets. Races still start, liquidate, checkpoint and settle without it.
- **One account per race.** Every trade writes the `League` account, so a race is capped at 48 runners and trades in one race are serial. Fine for events, not for thousands of runners.
- **Upgradeable on devnet.** "No admin over outcomes" holds for the deployed code: no instruction lets anyone, the creator included, override a result or a market. The deploy wallet still holds the upgrade authority; a mainnet version would freeze it or put it under a multisig.
- **Not a mainnet product yet.** mUSDC is a mock token. A real-money version would be framed as a skill contest, with geo-restrictions where needed.

## Questions judges ask

**Who is the real user?** A retail trader who wants a fair contest, and the spectator who wants to bet on them. Communities and perp DEXs that already run trading contests are the next users.

**Why does this need a blockchain?** The rules are the product: equal stacks, caps on loss, cuts at each checkpoint, payouts and market settlement. Enforced in a program, nobody (us included) can change an outcome, and a bet on a runner pays out from the league's state with no one to dispute it.

**What if the keeper stops?** Anyone can start the race, run a checkpoint, liquidate or settle a market from the race page, as long as it is due. Only market creation and the creator's fee need the creator wallet.

**Is the price feed trustworthy?** Every price that moves money is a Pyth Pro message whose signature the Pyth Pro program verifies in the same transaction; our program checks it is recent, in order and for the right feeds. The key that fetches prices is held by the server.

**Is this gambling?** On devnet it is a game with play money. A real-money version would be pitched as a skill contest, with the geo-restrictions that need.

**What did you build in the hackathon?** Everything in this repository, from 3 Dec 2026: the program, the website, the keeper, the tests and the scripts.

## Evidence

Perpathon has no outside players yet. Every race on chain so far was played by our own test bot wallets and the builder's own wallet, on devnet, to test the program, the keeper and the website. We would rather say so than count them as users.

What is on chain is real, though: [`/stats`](https://perpathon.vercel.app/stats) reads every race, trade, settled survival market and claim straight from the League accounts and links each to Solana Explorer. It counts everything, bots included, and the totals grow with every race that is run.

**A full-size race, run on devnet** (6 to 7 Dec 2026, Sprint 6110, with our own bot wallets): 9 runners paid 10 mUSDC each into a 90 mUSDC pot; 3 checkpoints, 7 minutes apart; the keeper made and seeded 8 survival markets with 50 mUSDC each; 2 runners survived (final stacks 10,188.73 and 9,846.88 chips) and 7 were cut. After the last checkpoint the keeper had the program resolve all 8 markets, claimed the creator fee (4.5 mUSDC, 5% of the pot) and swept the market authority.

**Tests** (as of 8 Dec 2026). Rust: 114 test functions (42 inside the program's source and 72 in its integration tests), among them LiteSVM integration tests that load the same SBPFv3 program that is deployed. Website: 772 tests (vitest). Client package: 68. Scripts and keeper: 110. Plus a devnet smoke test that runs a 3-runner league through every instruction. Run them as in [docs/DEVELOPING.md](docs/DEVELOPING.md).

## Roadmap

1. **Now:** Sprints with friends and communities on devnet, to see what makes people come back.
2. **Real-USDC leagues on mainnet,** as a skill contest, with the upgrade authority frozen or under a multisig.
3. **Route real orders to Phoenix or Pacifica** through their builder codes, so a runner's trades are real fills and the league earns a share of the fees.
4. **Leagues as a service** for perp DEXs and communities that want to acquire and retain traders.
5. **Sharding** the league state so a race can hold thousands of runners.

## Built during the hackathon, and what we use

<p align="center">
  <img src="docs/img/built-with.png" alt="Built with Solana, Anchor, Pyth, PREDICT pm-AMM, Helius, Vercel, TradingView, Next.js and Rust" width="900">
</p>

The logos are the companies' own official files (sources and notes in [app/public/logos/SOURCES.md](app/public/logos/SOURCES.md)); the lobby shows the same strip, sliding. [Solana](https://solana.com), [Anchor](https://www.anchor-lang.com), [Pyth](https://pyth.network), [PREDICT pm-AMM](https://predict-pm-amm.dev), [Helius](https://www.helius.dev), [Vercel](https://vercel.com), [TradingView Lightweight Charts](https://www.tradingview.com/lightweight-charts/), [Next.js](https://nextjs.org), [Rust](https://www.rust-lang.org) (Rust logo: Rust Foundation, CC-BY 4.0).

Everything here was written for this hackathon, starting 3 Dec 2026. We build on:

- [pm-AMM](https://github.com/sparkfun-labs/pm-amm) (MIT), the program our markets run on. We call it and vendor its IDL; we did not change it.
- [Pyth Pro](https://docs.pyth.network) signed prices, verified on chain.
- Anchor, Next.js, the Solana wallet adapters (Phantom and Solflare) and lightweight-charts.

## More

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the system works end to end, with diagrams: a race, a trade, a checkpoint, the spectator markets, the keeper and the trust model.
- [docs/DEVELOPING.md](docs/DEVELOPING.md): toolchain, build, test, deploy, the keeper, the environment variables, the RPC relay.
- [docs/demo-checklist.md](docs/demo-checklist.md): how a Sprint is run and filmed, and what to do when something fails.
- [docs/superpowers/specs/2026-12-04-perpathon-design.md](docs/superpowers/specs/2026-12-04-perpathon-design.md): the design.
