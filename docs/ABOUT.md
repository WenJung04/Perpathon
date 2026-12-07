# Perpathon

**Everyone gets the same 10,000 chips. The bottom quarter is cut at every checkpoint. The survivors split the pot. And anyone can bet on who makes it, in prediction markets that the program creates and settles by itself.**

It is a trading contest for perps where skill beats bankroll, and a betting market on every runner, on Solana devnet with play money. Live: <https://perpathon.vercel.app>

## The problem

- **Retail leverage mostly loses.** When Europe's regulator (ESMA) restricted leveraged CFDs in 2018, it cited national regulators' analyses showing that 74% to 89% of retail accounts typically lose money on them ([ESMA](https://www.esma.europa.eu/node/84933)). Perps are the on-chain cousin of that product, and a single wick can wipe a margin account, so most people never learn to trade them.
- **Trading contests are won by wallet size.** Leaderboards reward the biggest bankroll or the most volume, which also invites wash trading.
- **Prediction markets get disputed.** Outcomes are settled by a vote or a company committee, and a market on one person usually has no liquidity at all.

## How it works

Everyone buys in with 10 mUSDC and gets the same 10,000 chips. You trade SOL, BTC and ETH perps, long or short, up to 20x, and the most you can lose is the buy-in. At each checkpoint, runners who barely traded are cut first, then the bottom 25% by equity (at least one, never the last survivor). After the last checkpoint the survivors split the pot in proportion to their final equity.

For the first 8 runners, the program opens a pm-AMM market, "Will this runner survive?", starting at 0.75 to the power of the number of checkpoints. When the race ends, the program settles each market from that runner's status. Nobody votes, and nobody (us included) can change a result.

## One race, start to finish

In Sprint 6110, nine runners paid 10 mUSDC each into a 90 mUSDC pot (our own bot wallets, each with a fixed strategy). Runner 005 shorted SOL, finished with 10,188.73 chips and was one of two survivors. The program had opened "Will runner 005 survive?" at 42.19% YES (0.75 cubed, for 3 checkpoints), the keeper seeded it with 50 mUSDC, and after the third checkpoint the program resolved it YES on its own. Runner 001 went long SOL, finished on 9,868.82 and was cut at a checkpoint, so that runner's market resolved NO. Seven of the nine were cut. The creator fee of 4.5 mUSDC (5% of the pot) was claimed, and the market authority was swept.

## Verified on chain

Every row is a devnet transaction you can open. All 56 transactions of this race (creation, 9 joins, 15 trades over three rounds, 8 markets created and 8 seeded, the keeper's token-account setup, the start, 3 checkpoints, 8 resolutions, the fee claim and the sweep) were checked on 7 Dec 2026: every one is confirmed on devnet with no error.

| What happened | Transaction |
| --- | --- |
| Race created (Sprint 6110, 3 checkpoints, 7 minutes apart) | [`WRsV51wK…u2w7c4`](https://explorer.solana.com/tx/WRsV51wKTZx9PijxeAGZgFJNiqWfnmd27VM4w4YvhXJ8jt2fiKV4wH5P54fqzG1hZLpezdv6v5g9WLV3eu2w7c4?cluster=devnet) |
| Runner 005 joins for 10 mUSDC (unpriced, no oracle needed) | [`bTmZX2qi…DuS8uP`](https://explorer.solana.com/tx/bTmZX2qiaE37AxWzw8xghRgRjvAebjjsJaysaFqF6jzstdHXPXZfnXwii69Tj5PcccikGXKwjf3sCZvpVDuS8uP?cluster=devnet) |
| Program creates the survival market for runner 005, opening at 42.19% YES | [`5bxxCbCL…FGpbpR`](https://explorer.solana.com/tx/5bxxCbCLcigmxT2jEBYVdh1euyAZiHwfvddtinsJTMtrLJoPL8U8CKjpMYyd2RRUowNLvV4XJJsSneZnGyFGpbpR?cluster=devnet) |
| Market for runner 005 seeded with 50 mUSDC | [`3QPgDkXK…cAFPeh`](https://explorer.solana.com/tx/3QPgDkXKxiut3Qoks885vw3FfUfkSfRtdC8pMqv2H1DrMRmPyAT84cEGsZYHPdVcvbEPTJmUXwzs7mnkmQcAFPeh?cluster=devnet) |
| Race starts | [`54NkAYew…UdA4NL`](https://explorer.solana.com/tx/54NkAYewaewwGgaFedasSaVAKN5noQgnDXXLJXhJo4zztKyZD1pBLC2Kpc47DBA3UeJ2xLHNxPgDcsXs76UdA4NL?cluster=devnet) |
| Runner 005 opens a short SOL position at a Pyth Pro signed price | [`5BAx9VkX…npU32y`](https://explorer.solana.com/tx/5BAx9VkXUrATCRvNZN3j6U9wLYSxaTDzgGew5iDXJarzBXDQguhUM7VycVn1kGbTujSEbVGdr2EdQVEPrBnpU32y?cluster=devnet) |
| Checkpoint 1 (cuts the idle runners first, then the bottom quarter) | [`5foXmKf7…XdCbzT`](https://explorer.solana.com/tx/5foXmKf7b32vUs9JVCwd4UzmoBwz3ec92q4BjNFDiVPb87M52mmztmu7LD7WzmUMunMMAAuyoJzFa2Zj7FXdCbzT?cluster=devnet) |
| Checkpoint 2 | [`hMxnTF52…4vzVir`](https://explorer.solana.com/tx/hMxnTF52THBzHvQFk8KDEsB1W1c1ZTC2WUe588qQRJndpwhXj4xGCNDJpXjMo41YoN9KZmzb3EzGaeyXT4vzVir?cluster=devnet) |
| Checkpoint 3 (the last: the race is FINISHED) | [`4p4BfADv…AcaFXF`](https://explorer.solana.com/tx/4p4BfADvWSfmi1whRZ1BcP6cfr4UJCDaMNYYmWtrWdo3NFwKhxsk5gULE4joC2rM1CRvBcvjMR2rV8EPx4AcaFXF?cluster=devnet) |
| Market for runner 005, a survivor, resolved YES by the program | [`jxiEtc5T…JodCqy`](https://explorer.solana.com/tx/jxiEtc5T8bF3nchpA6hPqj9SFHaA25tm7cfv9bzCDUEcLmZSUTk5wgsEGEpeZPzENrejrDWmy2M6C1tZzJodCqy?cluster=devnet) |
| Market for runner 001, who was cut, resolved NO by the program | [`2S1U37iM…8Wi9DP`](https://explorer.solana.com/tx/2S1U37iM4Ts4zJaw4kgcCWTAoLrgD7WYHHGdGB2xnNzTj6rRg4TQ6764No9LXAmLhPmFCRXPwEDcZufUPX8Wi9DP?cluster=devnet) |
| Creator fee claimed (4.5 mUSDC, 5% of the 90 mUSDC pot) | [`5Y5jwK8V…ePz9yP`](https://explorer.solana.com/tx/5Y5jwK8VQ2vPCYcgjmfK7aCvYhH6jLjCX4PojzXEsaitZRwUCpdKoDjy1schxWo1YEbJE6AgSnz9E6PHCWePz9yP?cluster=devnet) |
| Market authority swept | [`49saERDS…Jt18FE`](https://explorer.solana.com/tx/49saERDSVZvDhXzMC12vNztTkPSwndbpLvUpe31ScqW2Crigf3ittZqNXsehLj4pMBs5DLT4yZTvSQudDDJt18FE?cluster=devnet) |

Runners claim their own payouts from their own wallets. Our bots did not claim in this race, so there is no claim transaction above; real-player claims are counted on the site's `/stats` page.

## Why Solana

1. **A signed price inside every transaction.** Each trade, liquidation and checkpoint carries a Pyth Pro signed price. An ed25519 instruction placed right before ours proves the signature, and our program has the Pyth Pro program check it in the same transaction. These transactions use about 22k to 98k compute units and a base fee of about 10,000 lamports, so a race of many small trades is cheap.
2. **Composability.** Our program is the creator and resolver of the pm-AMM markets. It signs for them through a PDA and calls pm-AMM by CPI, so the markets exist and settle with no human in the loop. The pm-AMM program is untouched.
3. **Mobile wallets and speed.** Phantom and Solflare work and the layout is built for a phone, so a spectator can bet from where they are, with confirmations in seconds.

## What we built (counted on 8 Dec 2026, from `git ls-files`)

| | |
| --- | --- |
| Program (Rust, Anchor) | 11 instructions, 2,913 lines of source and 4,247 lines of tests; 114 test functions, including LiteSVM tests that load the same SBPFv3 binary that is deployed |
| Website (Next.js, no database) | 7,291 lines of TypeScript and 7,585 lines of tests; 769 tests; light and dark mode; pages for the lobby, each race and `/stats`; four server routes (price, RPC relay, faucet, history) |
| Client package | 68 tests |
| Keeper and scripts | 110 tests; the keeper starts races, runs checkpoints, liquidates, creates and seeds the markets, resolves them, takes the seed liquidity back, claims the fee and sweeps |
| Time | More than 90 commits since 3 Dec 2026; everything here was written for this hackathon |

## Design and risk decisions

- **Equity decides, not volume.** Ranking is by chips, so extra wallets earn nothing, and the loss is capped at the buy-in. Idle runners go first, so a runner cannot sit still and hope.
- **The program can only say what happened.** `resolve_spectator_market` answers YES for a survivor of a finished race and NO otherwise, and only after pm-AMM's own end time. There is no instruction that lets anyone override a result.
- **A price the program cannot verify is never used.** Trades accept a Pyth Pro price up to 10 s old (a wallet approval takes seconds). Liquidations and checkpoints are stricter: at most 5 s old, never older than the league's newest price, and a checkpoint price must be stamped after its deadline.
- **Anyone can crank it.** Start, checkpoint, liquidate and settle are public once due, so the keeper is a convenience, not an authority.
- **We wrote down how it can be abused.** Betting against yourself, many wallets, thin markets and the 10-second window are listed with their limits and fixes in the README's "Integrity and known limitations".

## What is real, and what is not

- **Real:** the program deployed on devnet (`2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq`), real Pyth Pro signed prices verified on chain, the real pm-AMM program and its markets, and every transaction in the table.
- **Not real:** it is devnet, and mUSDC is PREDICT's mock token, so nothing here has money value. Trades fill at the signed Pyth price with a 5 bps fee: no order book, slippage or funding. The program is upgradeable and the deploy wallet holds the authority, which a mainnet version would freeze or put under a multisig. The race above used our own bot wallets.
- **Built on:** pm-AMM (MIT, unmodified; we vendor its IDL), Pyth Pro, Anchor, Next.js and the Solana wallet adapters. Helius's devnet RPC serves our deploys, our keeper and the website's RPC relay (the browser never sees the key).

## What is live

- Site: <https://perpathon.vercel.app> (create or join a race, trade, bet, watch `/stats`)
- Source: the GitHub repository linked in this submission, with [docs/ARCHITECTURE.md](https://github.com/WenJung04/Perpathon/blob/main/docs/ARCHITECTURE.md) explaining how a race, a trade, a checkpoint and the markets work, and a README with the limitations
- Settled race: league [`84z22YJS…EV7WQ`](https://perpathon.vercel.app/league/84z22YJSxqwDrqTZdSukz77woXNty4XWQ47WVeXEV7WQ) on the site; its markets [`56d38e3a…QibKY`](https://explorer.solana.com/address/56d38e3aicVh61DLoh1rcZqnZrVTypNhBxFGRo8QibKY?cluster=devnet) (runner 005, YES), [`HPZiHNxS…xvE`](https://explorer.solana.com/address/HPZiHNxSpsh3hmiELZg3ZAu1SG8LRM1bkVzXLszi6xvE?cluster=devnet) (runner 007, YES) and [`D7gd3ESR…hxo3s`](https://explorer.solana.com/address/D7gd3ESRRNhr4NL8YfXgFcuRrMM2tFhjKjSJgidhxo3s?cluster=devnet) (runner 001, cut, NO)

## What is next

1. Sprints with friends and communities on devnet, to see what makes people come back.
2. Real-USDC leagues on mainnet, as a skill contest, with the upgrade authority frozen or under a multisig.
3. Route real orders to Phoenix or Pacifica through their builder codes, so a runner's trades are real fills and the league earns a share of the fees.
4. Leagues as a service for perp DEXs and communities that want to acquire and retain traders.
5. Shard the league state so a race can hold thousands of runners.
