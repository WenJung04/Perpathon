# Scorecard: Perpathon against the judging criteria

An internal working document, written 6 Dec 2026 and brought up to date on 8 Dec 2026, deadline Wed 9 Dec 5:00am MYT (Tue 8 Dec 4pm ET); aim to submit by about 1:00am MYT. It scores where we stand, then ranks what is left by how much it moves the score for the effort. Scores are my estimates out of 5; the hackathon names the questions the judges ask but publishes no percentages, so "weight" below is my judgment.

## The questions and where we stand

**Main track** ("could this be a real product people will actually use?"):

| Criterion | Now | Why | What lifts it |
| --- | --- | --- | --- |
| Real user and problem | 3 | The problem table is researched and the users are named, but nobody outside us has played yet, so there is no first-hand evidence of a user. | A Sprint with real friends: their wallets, their trades, a quote or two. Put the numbers in the README's Evidence table. |
| Working end-to-end demo | 4 | The whole flow works on devnet (join, trade, checkpoint cut, bet, finish, claim, market settles itself), checked with up to 10 runners and with Phantom. The site opens without a login (checked signed out on 8 Dec) and the `/api/rpc` relay runs on its own upstream key. | Open the site to the public, deploy the relay, and run one full race through it before filming. |
| Why Solana | 4 | A strong, specific answer: a signed Pyth Pro price verified in every transaction, and our program creating and settling pm-AMM markets by CPI. It is in the README. | Say it in the video in one sentence with the Explorer open on a settled market. |
| Execution quality | 4 | 114 Rust tests, 769 website tests, 68 client tests, 110 keeper and script tests, a keeper with a rent guard that also takes the markets' seed liquidity back, an RPC relay with no key in the browser, light and dark mode. Soft spots: the bet dialog quotes the price and refuses a bet that slips past its limit but has no separate price-impact warning, and mUSDC shows as "Unknown Token" in wallets (only PREDICT can fix that). | Price-impact warning; a code review pass before the final deploy. |
| Presentation | 1 (nothing yet) | The videos are not recorded yet (8 Dec). The judges see the product through it and through the README. | The 2:30 video. The shot list is in `docs/demo-checklist.md`. |

**pm-AMM bounty** (a bonus; traction counts most, and we are not running a campaign):

| Criterion | Now | Why | What lifts it |
| --- | --- | --- | --- |
| Traction | 1 | Real players so far: none (bots only). A Sprint with friends gives a handful of real wallets, which is honest and small. | The same Sprint. Do not inflate with bots; the README says bots are excluded. |
| Why pm-AMM | 4 | A specific argument (a random-walk equity, liquidity shrinking as sqrt(time left), no order book for one-person markets). It is in the README. | Nothing needed. |
| Narrative | 4 | One idea, "a survival marathon with a market on every runner". | Keep the video to that one idea. |
| Depth of integration | 4 | Our program creates and settles the markets by CPI from a data-less PDA, and splits the creator's fee share. | One line in the video with the market account on Explorer. |
| Works end to end | 4 | Created, traded, settled, claimed, all on devnet. | The same run as above, shown. |
| Standalone potential | 3 | Markets on any metric of an on-chain game are reusable, but we have not shown a second use. | A line in the roadmap; nothing more. |

## What could cost us the most

1. **No video.** Everything the judges cannot try themselves, they see in the video.
2. **The repository is still private.** Judges must be able to open the code; make it public before submitting.
3. **The live demo breaks on rate limits or a missing key.** The relay and the dedicated RPC key are the fix; the races of 7 and 8 Dec ran through them.

## Fixes, ranked by weight over effort

Status on 8 Dec 2026. "You" means it needs your account or your decision.

| # | Fix | Status |
| --- | --- | --- |
| 1 | A separate Helius key as `RPC_UPSTREAM_URL` on Vercel, then `vercel --prod`. | Done 7 Dec (you). Check the Helius dashboard counter to confirm the relay uses it. |
| 2 | A full test race through the live relay: slider, chart, trade, close, bet, claim. | Done: Sprint 6110, Sprint 0963 and Sprint 5896 ran end to end. |
| 3 | Turn off Vercel Authentication; open the site signed out. | Done; the site opens without a login. |
| 4 | A Sprint with real friends, keeper running, screen recorded. | Not done. There are no outside players yet, and the README says so. |
| 5 | Record and cut the demo video (2:30) and the technical video. | Open (8 Dec). |
| 6 | Fill the README's TBD: the demo video link. | Open; waits for the video. |
| 7 | Decide the early-end rule (a race that ends before its last checkpoint because one runner is left). | Not done. |
| 8 | Price-impact warning in the bet dialog. | Not done; the dialog already refuses a bet that slips past its limit. |
| 9 | Rewrite the old commits that carry the university email. | Done 7 Dec. |
| 10 | A whole-branch code review and one fix wave. | Done 8 Dec as an audit (rate limit on the faucet route, security headers, official-mint filter). |
| 11 | Seed depth per market. | Done: 50 mUSDC per market, taken back by the keeper after each race. |
| 12 | The 375 px finished-race page. | Done 7 Dec. |
| 13 | Ask the PREDICT team for mUSDC token metadata. | Not done; only they can add it. |
| 14 | The short slide deck. | Open (8 Dec), built in Canva. |

Still ahead: make the repository public, record both videos, fill the README's video link, tag the submitted commit and submit.

## What not to do

- No traction campaign. It was decided on 4 Dec and the bounty is a bonus.
- No new features. Each one is another thing to break before filming.
- No mainnet, no real money. Devnet is accepted, and what the judges reward is a real product with real users, not the cluster.
