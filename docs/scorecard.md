# Scorecard: Perpathon against the judging criteria

An internal working document, written 6 Dec 2026, deadline Wed 9 Dec 5:00am MYT (Tue 8 Dec 4pm ET); aim to submit by about 1:00am MYT. It scores where we stand, then ranks what is left by how much it moves the score for the effort. Scores are my estimates out of 5; the hackathon names the questions the judges ask but publishes no percentages, so "weight" below is my judgment.

## The questions and where we stand

**Main track** ("could this be a real product people will actually use?"):

| Criterion | Now | Why | What lifts it |
| --- | --- | --- | --- |
| Real user and problem | 3 | The problem table is researched and the users are named, but nobody outside us has played yet, so there is no first-hand evidence of a user. | A Sprint with real friends: their wallets, their trades, a quote or two. Put the numbers in the README's Evidence table. |
| Working end-to-end demo | 4 | The whole flow works on devnet (join, trade, checkpoint cut, bet, finish, claim, market settles itself), checked with up to 10 runners and with Phantom. Two things stand between a judge and it: Vercel Authentication is still on, and the `/api/rpc` relay is not live until `RPC_UPSTREAM_URL` is set and the site is redeployed. | Open the site to the public, deploy the relay, and run one full race through it before filming. |
| Why Solana | 4 | A strong, specific answer: a signed Pyth Pro price verified in every transaction, and our program creating and settling pm-AMM markets by CPI. It is in the README. | Say it in the video in one sentence with the Explorer open on a settled market. |
| Execution quality | 4 | 114 Rust tests, 642 website tests, 95 script tests, a keeper with a rent guard, an RPC relay with no key in the browser. Soft spots: the bet dialog does not warn about price impact, the 375 px finished-race page is unpolished, mUSDC shows as "Unknown Token" in wallets (only PREDICT can fix that). | Price-impact warning; a code review pass before the final deploy. |
| Presentation | 1 (nothing yet) | The video does not exist. The judges see the product through it and through the README. | The 2:30 video. The shot list is in `docs/demo-checklist.md`. |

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

1. **The judges cannot open the site.** Vercel Authentication is on. This is a zero, not a point, so it comes first.
2. **No video.** Everything the judges cannot try themselves, they see in the video.
3. **The live demo breaks on rate limits or a missing key.** The relay and the dedicated RPC key are the fix; run one full race through them before filming.

## Fixes, ranked by weight over effort

Effort is my estimate of hands-on time, not elapsed time. "You" means it needs your account or your decision.

| # | Fix | Moves | Effort | Who |
| --- | --- | --- | --- | --- |
| 1 | Make a separate Helius key, set `RPC_UPSTREAM_URL` (Sensitive; Production and Preview) on Vercel, run `vercel --prod`. | Demo, execution | 15 min | You |
| 2 | Say "race": I run the 8-runner test race through the live relay to check the slider, chart lines, trade, close, bet and claim. | Demo, execution | 30 min, mostly waiting | Me, then you |
| 3 | Turn off Vercel Authentication and revoke the Protection Bypass for Automation secret. Open the site in an incognito window with no login. | Demo (the gate) | 10 min | You |
| 4 | Sprint with friends (4 to 8 real wallets), keeper running, screen recorded throughout. | Real user, traction, video footage | 2 to 3 h, mostly waiting | You, with me on the keeper |
| 5 | Record and cut the 2:30 video from the Sprint clips. | Presentation | 2 to 3 h | You |
| 6 | Fill the README's TBDs: video link, a settled race and two resolved markets on Explorer, the Evidence numbers (real wallets only). | Real user, narrative | 20 min | Me, with your links |
| 7 | Decide the early-end rule (a race that ends before its last checkpoint because one runner is left). My recommendation: option A, UI only. | Execution | 10 min decision, 1 h work | You, then me |
| 8 | Price-impact warning in the bet dialog. | Execution, integrity story | 1 h | Me |
| 9 | Rewrite the old commits that carry the university email, then force-push. A force-push needs your OK; do it before the repo goes in front of judges. | Privacy | 20 min | You decide, then me |
| 10 | A whole-branch code review pass, then one fix wave. Ask first. | Execution | 1 to 2 h | Me |
| 11 | Seed depth 50 to 100 mUSDC per market. It costs the keeper wallet more mUSDC (8 markets: 800) and changes how thin the markets look. | pm-AMM story, integrity | 10 min | You decide |
| 12 | The 375 px finished-race page. | Execution | 1 h | Me |
| 13 | A short message to the PREDICT team asking for mUSDC token metadata, since only they can add it. | Polish | 5 min | You send, I draft |
| 14 | The optional 6-slide deck. The design notes say the working product decides the score and slides alone will not. | Presentation | 2 h | Skip unless time is left |

Order to do them: 1, 2, 3, then the review (10) and fixes 7 and 8 before the real Sprint so the footage shows the final product, then 4, 5, 6, 9 and submit. Items 11 to 14 are the first to drop.

## What not to do

- No traction campaign. It was decided on 4 Dec and the bounty is a bonus.
- No new features. Each one is another thing to break before filming.
- No mainnet, no real money. Devnet is accepted, and what the judges reward is a real product with real users, not the cluster.
