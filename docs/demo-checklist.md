# Demo checklist

Two parts: (A) your manual check of the deployed site, with one real Sprint; (B) the Sprint with friends that gets filmed for the 2:30 video. Deploy steps are in [DEVELOPING.md](DEVELOPING.md) (Website > Deploy on Vercel). Everything runs on devnet with play money.

Facts that shape the plan: a Sprint is 4 checkpoints, 10 minutes apart (race time after the start: 40 min); the minimum start delay is 2 minutes; a race needs 2 runners; a runner must trade at least 10,000 chips of notional in every stage or is cut first; only the keeper (or the creator's scripts) makes survival markets, only for the first 8 joiners, and only before the start.

## A. Manual check of the preview (about 60 minutes, 3 wallets)

**Set up**
- [ ] Keeper wallet: the `KEYPAIR_PATH` wallet, imported into Phantom. About 1 SOL and 150 mUSDC (`npx tsx scripts/faucet.ts <pubkey>`; faucet gives 1,000 per wallet per hour).
- [ ] Solflare: a second wallet, at least 0.2 SOL.
- [ ] Both wallets on devnet. Phantom: Settings > Developer Settings > Testnet Mode, then pick Solana Devnet. Solflare: Settings > Network > Devnet. The site does not detect the wallet's cluster; on the wrong one balances read 0 and transactions fail.
- [ ] Devnet SOL from faucet.solana.com (link on the site: "Get devnet SOL"). It is rate limited per person, so get it first.
- [ ] Preview URL open in a browser with Phantom, a second browser or profile with Solflare. Vercel Authentication means you must be logged in to Vercel to open a preview.

**Walk through**

| # | Do | Look for |
| --- | --- | --- |
| 1 | Open `/` without a wallet. | Dark header with the market strip under it (SOL, BTC and ETH with live price and 24h change, all three visible at 375 px), a sun/moon switch for light and dark mode, "Outlast the market.", three market cards with sparklines, the Races table or "No races yet". A race in registration shows the price chart beside the join panel. No red errors in the console, no 429 in the Network tab. `/stats` loads from the header link (zeros are fine). |
| 2 | Connect Phantom, then Solflare (second browser). | Wallet button shows the short address; reload keeps the connection. The modal lists both wallets. |
| 3 | "Get mUSDC" (header or the strip near the bottom of the lobby) with each wallet. | Balance shows 1,000 mUSDC within a few seconds. A second request inside an hour answers with the faucet's own words (not a crash). |
| 4 | Phantom (keeper wallet): "Create a race", Sprint, start in 6 minutes. Approve once. | The race appears in the table within about 5 s and opens at `/league/<pk>`. The page title and the lobby row both say "Sprint NNNN". |
| 5 | Right away, in a terminal: `npm run keeper -- --league <pk> --once` (dry run, sends nothing), then `npm run keeper -- --league <pk> --send`. Leave it running. | Dry run prints the plan. With `--send` the log shows markets created and seeded as runners join. First time the keeper sends for real: watch it. |
| 6 | Join with Phantom and with Solflare ("Join for 10 mUSDC"). | The runner count rises on the lobby row and the league page without a reload (polling). Do the Solflare steps in Solflare itself: join, trade and bet each have to prompt and confirm there. |
| 7 | Survival markets card (after joining, before the start). | A market per runner, opening near 32% YES. |
| 8 | At the start time: the keeper starts the race. Check the course line and clock. | Status "Live, checkpoint 1 of 4"; countdown matches the chain clock, not your PC clock. |
| 9 | Trade with both wallets: pick SOL, Long, size so the leverage reads about 5x, confirm. Do it again with a short in BTC. | One prompt per trade; chips, equity and the leaderboard move; the trade count rises on `/stats` (within 30 s). Over 20x is refused. Together the trades in a stage must reach 10,000 chips of notional each. |
| 10 | Solflare: Buy yes on the Phantom runner (survival markets, 5 mUSDC). | The bet dialog quotes tokens and a price; after confirming, "You hold ... YES" appears and the YES price moves. First bet creates token accounts (about 0.008 SOL). |
| 11 | About 1 minute before checkpoint 1: stop the keeper (Ctrl-C). At the deadline press "Run checkpoint" on the site. | The button shows only after the deadline. Approve at once (the price is good for 5 s). The idle or lowest runner is cut, "runners left" drops, the course line advances. Then restart the keeper with `--send`. |
| 12 | Let the keeper run the other checkpoints. | One transaction per checkpoint, a few seconds after each deadline; the race goes FINISHED after the fourth. |
| 13 | Finish: "Claim N mUSDC" with the surviving wallet; the bettor presses "Claim winnings" if their side won. | mUSDC balance rises by the payout; the market card says "Settled YES" or "Settled NO"; the creator wallet can "Claim fee" and "Sweep". The keeper does the fee and sweep by itself and then exits. |
| 14 | `/stats`. | Races, players, trades, volume and survival markets match what you did, within 30 s; settled markets are listed; the Explorer links open on devnet. |
| 15 | Phone, 375 px wide (or browser device mode): lobby, a race, `/stats`. | No sideways scroll, buttons at least 44 px, the course line scrolls by keyboard. |

**Known soft spots** (from the build reports; none is a blocker, know them so they do not surprise you on camera)
- Approving a checkpoint or liquidation takes longer than 5 s: "Prices moved, try again", second prompt. The keeper has no such delay, so use it for real races.
- The trade preview uses a price about 2 s old; near 20x a trade can be refused with "Trade exceeds the maximum leverage". Use 5x to 10x on camera.
- Creating a race needs about 0.375 SOL. The start time is fixed when you click: sit on the wallet prompt longer than the start delay and the program says "Invalid league parameters".
- Very late in a market (seconds before the end) a bet can be refused with "The price moved before your bet went through". Bet early.
- The quote of a bet is a float estimate, off by a few units at most; the 2% slippage floor covers it.
- Many people on one Wi-Fi share one IP: `/api/price` allows 20 requests per 10 s per IP and then answers 429, and prices go stale. Film on a hotspot or a home line.
- No websockets (public devnet drops them): everything polls, so a change can take up to 5 s to show. The lobby reads all leagues every 5 s per open tab.
- The keeper only makes markets for the creator wallet's races, and not after the start. A race made with another wallet is started, liquidated, checkpointed and settled, but has no markets.
- The keeper's sending path had only been tested with stubs before step 5: if it misbehaves, stop it (Ctrl-C) and use the site's buttons (Start, Run checkpoint) instead.

## B. Sprint with friends and the video

**The day before**
- [ ] Production deployed (`vercel --prod`) and part A done on it or on the preview with the same settings. The production URL has no Vercel login wall for friends.
- [ ] `RPC_UPSTREAM_URL` set on Vercel (Sensitive) to a dedicated devnet RPC with a key of its own. The browser reaches it only through `/api/rpc`; leave `NEXT_PUBLIC_RPC_URL` unset. Redeploy after changing it.
- [ ] Keeper wallet: at least 1 SOL and 450 mUSDC (50 per market for the first 8 runners, from the faucet in 1,000 chunks).
- [ ] Tell friends: install Phantom or Solflare, switch to devnet, get SOL at faucet.solana.com before the evening, then use "Get mUSDC" on the site. Ask for 4 to 8 runners.
- [ ] A hotspot or a wired connection for the recording machine, OBS (or Loom) at 1080p, two browser windows (host wallet and a viewer wallet), a third window with the Solana Explorer.

**Run it** (T is the moment you create the race)
1. T+0: create the Sprint with the keeper wallet, start in 15 minutes. Post the link `/league/<pk>` in the group chat. Start `npm run keeper -- --league <pk> --send`.
2. T+0 to T+15: friends join; the markets appear; announce the rule: trade at least 10,000 chips of notional (about 1x your stack) before the first checkpoint or you are cut first.
3. T+15: the race starts (keeper). Checkpoints land at T+25, T+35, T+45, T+55; the keeper runs each a few seconds after its deadline.
4. After the last checkpoint: claims (each friend), the keeper resolves the markets, claims the fee and sweeps, then exits. Leave the terminal open until it says so.
5. Afterwards, collect for the submission: the league address, two resolved market addresses, one claim transaction, and a screenshot of `/stats`, all as devnet explorer links.

**Clips to record during the Sprint** (record the whole screen throughout, then cut)

| Video time | Shot | Capture it when |
| --- | --- | --- |
| 0:00 to 0:20 | The problem: wick liquidations, whale leaderboards, disputed outcomes. Slide or voice over the lobby hero. | Any time. |
| 0:20 to 0:40 | What it is: lobby, then a race page. "Same 10,000 chips for everyone, 20x max, bottom quarter cut at every checkpoint, survivors split the pot." | Registration. |
| 0:40 to 0:50 | Faucet then Join (two clicks, wallet popup). | Registration, with a fresh wallet. |
| 0:50 to 1:05 | A leveraged trade: choose SOL, Long, 10x, preview, confirm; leaderboard moves. | First stage. |
| 1:05 to 1:25 | The checkpoint cut, live: the countdown reaching 00:00, the keeper's transaction landing, "runners left" dropping, cut rows greyed. | From 30 s before to 30 s after a checkpoint (the second one reads best: more runners, still a crowd). |
| 1:25 to 1:40 | A spectator buys YES on a player: Buy yes, amount, quote, confirm, price moves. | Any open stage; use a different wallet from the player. |
| 1:40 to 2:00 | Finish: survivors, payouts, "Claim", then the explorer: the league account and a market account showing resolved, the settlement transaction. | After the last checkpoint. |
| 2:00 to 2:20 | Traction: `/stats` with the real numbers; why Solana (Pyth Pro signed prices checked on chain, pm-AMM markets that settle with no admin). | After the Sprint. |
| 2:20 to 2:30 | Roadmap: real-USDC leagues on mainnet, routing to Phoenix and Pacifica, leagues as a service. | Slide. |

The demo section is 80 s but the race is 40 min: it is edited down from clips, never recorded straight. Record every checkpoint, you will not know which one looks best.

## If something fails

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Lobby stays on "Loading races", or "Races could not be loaded"; Network tab shows 429 | The RPC provider's limit (the relay is on the public devnet node because `RPC_UPSTREAM_URL` is unset) | Set `RPC_UPSTREAM_URL` on Vercel to a dedicated devnet RPC and redeploy. The key stays on the server. |
| "Prices are unavailable, try again" on every trade; `/api/price` returns 502 | `PYTH_API_KEY` missing or wrong in Vercel for this environment (Production versus Preview), or Pyth is down | Vercel dashboard > Logs: `[api/price] Pyth Pro failed: ...` (the key is masked). Fix the variable, then redeploy (a variable change only applies to new deployments). |
| "Too many price requests, wait a moment" | One IP is over 20 requests per 10 s (shared Wi-Fi, several tabs) | Wait 10 s, close extra tabs, or use a hotspot. |
| "Prices took too long to arrive" | `/api/price` took over 8 s (Pyth slow) | Try again; if it repeats, check Pyth status and the Vercel logs. |
| "Prices moved, try again" on Run checkpoint or Liquidate | Wallet approval took over 5 s | Approve right away; for real races let the keeper do it. |
| Faucet: "The faucet is unavailable" or "took too long" | PREDICT's faucet is down (502 or 504) | Retry in a minute. Fallback: `npx tsx scripts/faucet.ts <pubkey>` from your machine. |
| Faucet refuses with a "come back" message | One request per wallet per hour | Wait, or use another wallet. |
| "You need a little devnet SOL for fees" | Empty wallet; faucet.solana.com is rate limited | Use the link on the site, another network or login, or send SOL from another wallet. |
| Balances read 0, transactions fail in the wallet's simulation | Wallet is not on devnet | Switch Phantom (Testnet Mode, Solana Devnet) or Solflare (Network > Devnet) and reconnect. |
| "Invalid league parameters" when creating | The start time passed while the wallet prompt was open | Create again with a start of 5 minutes or more and approve quickly. |
| No survival markets on a race | The race was not made by the keeper wallet, the keeper was not running, or the race already started | Markets are made only by the creator wallet's keeper and only before the start. Make a new race. |
| Keeper logs `skipped` or a cooldown | Someone else did it first, or it is not due yet | Normal; it retries on its own. |
| Keeper stops with an error about the key or balance | `PYTH_API_KEY` or `KEYPAIR_PATH` missing in the root `.env`, or the wallet is out of SOL or mUSDC | Fix `.env` or fund the wallet; restart (everything is re-read from the chain). |
| Vercel build: `Can't resolve '@perpathon/client'` | The install did not run at the repo root | Project Settings > Build and Deployment > Install Command: `cd .. && npm ci`. |
| Preview URL asks to log in to Vercel | Deployment Protection on previews | Log in, use the production URL, or turn Vercel Authentication off in Settings > Deployment Protection. |
