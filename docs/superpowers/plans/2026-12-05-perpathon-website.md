# Perpathon Website & Keeper Implementation Plan (Plan 2 of 3)

> **For agentic workers:** Execute task-by-task (implementer subagent per task; ONE whole-branch review at the end, per the user's lighter-process decision). Steps use checkbox (`- [ ]`) syntax.

**Goal:** A playable devnet web app (lobby, league page with live race, trading, spectator bets, claims) plus a keeper that runs leagues unattended, deployed on Vercel.

**Architecture:**
- **Shared client.** A browser-safe TypeScript package `@perpathon/client` (instruction builders, PDAs, decoding, types, committed IDL) is used by:
  - the Next.js app (`app/`)
  - a server-only Pyth Pro module, used by a Next.js API route
  - Node scripts (`scripts/`: keeper, smoke)
- **Reads and writes.** The browser reads chain state over RPC and builds every transaction itself. For anything priced, it asks `/api/price` for a signed Pyth Pro update first; the key stays on the server.
- **Cranks.** Checkpoints and liquidations are permissionless. Any open league page can trigger them, and a keeper script covers unattended leagues.

**Tech Stack:** npm workspaces; Next.js (App Router, `create-next-app@latest`) + TypeScript + Tailwind; `@solana/wallet-adapter-react` (Wallet Standard: Phantom, Solflare); `@solana/web3.js` v1 + `@anchor-lang/core`; `@vercel/functions` (`metric`); vitest; Vercel hosting.

**Spec:** `docs/superpowers/specs/2026-12-04-perpathon-design.md` (§1–§3, R30/R33 price rules). Visual reference: Claude Design canvas https://claude.ai/artifact/HJ7uZQMdN16mEk8DivdBJm (artboards Main = league page, Lobby). Program status and interfaces: `.superpowers/sdd/2026-12-04-perpathon-program/task-10a-report.md` and `task-10b-report.md`.

## Global Constraints
- **Deadline:** submissions close Tue 8 Dec 4:00pm ET (Wed 9 Dec 5:00am MYT). This plan must be done by Mon 7 Dec, 22:00 MYT, leaving Tuesday for Sprint #2 filming and submission.
- **Devnet:**
  - program `2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq`
  - pm-AMM `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`
  - mUSDC `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` (6 decimals)
  - Pyth Pro program `pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt`, storage `3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL`, treasury `opsLibxVY7Vz5eYMmSfX8cLFCFVYTtH6fr6MiifMpA7`
  - Pro feed IDs SOL 6, BTC 1, ETH 2
- **Secrets:**
  - `PYTH_API_KEY` is server-only: never in client bundles, `NEXT_PUBLIC_*`, logs or responses.
  - Helius RPC URL: server-only too. The browser uses `NEXT_PUBLIC_RPC_URL` (default `https://api.devnet.solana.com`).
  - Never commit `.env*` (except names-only `.env.example`) or keypairs.
- **Price rules the client must respect (R33):**
  - trade ≤ 10 s old
  - liquidate and checkpoint ≤ 5 s old and not behind the league's `last_price_ts_us`
  - checkpoint price timestamp ≥ the deadline
  - always fetch right before signing
  - retry once with a refetch on `StalePrice` (error 6000); cranks up to 3 times
- **Transaction shape:** `[...computeBudget?, ed25519VerifyIx, programIx]`. The verify ix sits immediately before the program ix.
- **Look (from the canvas):**
  - colours: navy ink `#0C1633`, course blue `#1F4FFF`, finish yellow `#FFC800`, ground `#F3F5FA`, panel `#FFFFFF`, long green `#0E7A45`, short/cut red `#C2261B`, muted `#5A6480`
  - type: Big Shoulders Display (display numerals and headings) + Public Sans (text), tabular numerals
  - no emoji, no ALL-CAPS labels
  - real `<button>`/`<a>`/`<label>` elements; ≥ 44 px touch targets; mobile-first
- **Copy:** sentence case, plain verbs, the words used on the canvas.
- **Server routes:** add `metric()` from `@vercel/functions` (≥ 3.9.0) with an outcome counter plus a duration per route. Names: `price.fetch`, `price.fetch_ms`, `faucet.request`.
- **Commits:** logical commits ending with a blank line and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push or deploy without the user's go-ahead (Vercel needs their login).

## Review Focus
1. **Pyth key leakage:** the key must never be in client JS, `NEXT_PUBLIC_*`, error bodies or logs. Test that `/api/price` responses and error responses never contain it.
2. **A stale or concurrent price makes a trade fail:** the UI must refetch and retry once, then show "Prices moved, try again". It must never get stuck. Covered in Task 4.
3. **The page left open across a checkpoint or finish:** the UI must switch state (countdown → crank button → next stage → finish screen) without a reload. Covered in Task 6.
4. **No wallet, wrong network or no mUSDC:** show clear next actions (connect, get test USDC, get devnet SOL), never a blank panel or a raw error. Covered in Tasks 5–6.
5. **Phone width (390 px):** the league page stays usable. The leaderboard scrolls horizontally and the trade ticket sits above the fold. Covered in Task 6.

---

### Task 1: `@perpathon/client` package (browser-safe split)
Carried in from the Plan 1 review (R34, Important #4).

**Files:**
- Create:
  - `packages/client/{package.json,tsconfig.json,src/index.ts,src/idl/perpathon.json,src/idl/perpathon.ts,src/builders.ts,src/accounts.ts,src/pda.ts,src/pmAmm.ts,src/ed25519.ts,src/types.ts}`
  - `packages/client/src/server/pyth.ts`
  - `packages/client/test/*.test.ts`
- Modify:
  - root `package.json` (workspaces `["packages/*","app"]`)
  - `scripts/lib/client.ts` and `scripts/lib/pyth.ts` become thin Node wrappers (fs/env/faucet/clock) that re-export from the package
  - `scripts/build.sh` copies the IDL and types into `packages/client/src/idl/` on every build

**Interfaces (produces):**
- `@perpathon/client` (browser-safe, with no `fs`, `dotenv`, `process.env` or `import.meta.dirname` at module load):
  - IDs and addresses: `PROGRAM_ID`, `PM_AMM_PROGRAM_ID`, `MINT`, `PRO_ACCOUNTS`
  - PDAs: `leaguePda(creator, leagueId)`, `marketAuthorityPda(league)`, `pmAmmMarketAccounts(marketId)`
  - `getProgram(connection, wallet?)`, using the committed IDL
  - Account decoding: `decodeLeague(data): LeagueView`, `fetchLeague(program, pk)`, `fetchAllLeagues(program)`
  - Instruction builders: `createLeagueIx`, `joinIx`, `startLeagueIx`, `tradeIxs(update, ...)`, `liquidateIxs(update, ...)`, `runCheckpointIxs(update, ...)`, `claimIx`, `claimCreatorFeeIx`, `createSpectatorMarketIx`, `resolveSpectatorMarketIx`, `sweepIx`, plus pm-AMM `depositLiquidityIx` / `swapIxs` / `claimWinningsIx`
  - `ensureAtaIx(payer, owner, mint)`
  - `ed25519IxFor(messageBytes)`
- Types:
  - `ProUpdate = { messageHex: string; timestampUs: string; prices: { SOL: number; BTC: number; ETH: number } }` (serialisable)
  - `LeagueView` (camelCase fields; status and slot-status names)
- `@perpathon/client/server`: `fetchProUpdate({ apiKey, restUrl?, fetch?, notBeforeUs? }): Promise<ProUpdate>`, with bounded retries for network errors, 5xx and 429, and no retry on 4xx.

- [ ] **Step 1: write the failing tests.**
  - Builders produce the account order of the committed IDL for trade, liquidate and run_checkpoint. Decode `idl.instructions` and compare names and order.
  - `ed25519IxFor(fixture)` offsets match the Task 10a convention. Use `programs/perpathon/tests/fixtures/pyth_pro_message.json`.
  - `parseProResponse(fixtureResponse)` gives SOL/BTC/ETH > 0, and `timestampUs` equals the payload's timestamp.
  - `fetchProUpdate` retries twice on 503 and doesn't retry on 401 (stubbed fetch).
  - Importing `@perpathon/client` in a test with `fs` mocked to throw still succeeds (no module-load fs).
- [ ] **Step 2:** `npm test -w @perpathon/client` → FAIL.
- [ ] **Step 3:** move the code out of `scripts/lib/*`; keep behaviour identical; scripts import the package.
- [ ] **Step 4:** tests PASS; `npm run typecheck` passes for the package and scripts; `npx tsx scripts/read-prices.ts` still works.
- [ ] **Step 5:** commit `refactor: browser-safe @perpathon/client package shared by scripts and web`.

### Task 2: Next.js app shell with the canvas design system
**Files:**
- Create: `app/` (from `create-next-app@latest`, TS, Tailwind, App Router, src dir off)
- `app/app/layout.tsx`: `next/font/google` Big Shoulders Display and Public Sans; tokens in `app/app/globals.css` as CSS variables + Tailwind theme
- `app/components/{SiteHeader,WalletButton,DevnetPill,Providers}.tsx`
- `app/lib/env.ts` (public env only)
- `app/.env.example`
- `app/test/header.test.tsx`

**Interfaces (produces):**
- `<Providers>`: ConnectionProvider (`NEXT_PUBLIC_RPC_URL`), WalletProvider (Wallet Standard autodetect; Phantom and Solflare explicitly supported), a WalletModal
- `useProgram()` → `Program` bound to the connected wallet, or read-only
- the design tokens as Tailwind classes (`bg-ground`, `text-ink`, `bg-course`, `bg-finish`, `text-long`, `text-short`, `text-muted`, `font-display`)

- [ ] **Step 1:** test that `SiteHeader` renders the "Perpathon" link, the nav links Races and Stats, the "Devnet, play money" pill, "Get test USDC" and a wallet button (vitest + Testing Library).
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** implement the header to match the canvas header (navy bar, yellow underline on the current nav item).
- [ ] **Step 4:** PASS, plus `npm run build -w app` succeeds with no type errors.
- [ ] **Step 5:** commit `feat(web): Next.js shell, wallet providers and race-day design tokens`.

### Task 3: Server routes `/api/price` and `/api/faucet`
**Files:**
- Create: `app/app/api/price/route.ts`, `app/app/api/faucet/route.ts`, `app/lib/server/{pyth.ts,metrics.ts}`, `app/test/api-price.test.ts`, `app/test/api-faucet.test.ts`

**Interfaces (produces):**
- `GET /api/price?notBeforeUs=<µs>` → `200 ProUpdate`. In-memory cache with a 400 ms TTL, shared across requests. On `notBeforeUs` greater than the cached timestamp, refetch.
  - Errors → `502 { error: "Prices are unavailable, try again" }`, with no upstream body echoed.
  - Simple per-IP limit of 20 requests per 10 s → `429`.
- `POST /api/faucet { wallet }`:
  - validate the base58 pubkey
  - proxy to the PREDICT faucet (`https://pm-amm-devnet.vercel.app/api/faucet`) with a 10 s timeout
  - return `{ ok, amount?, error? }`
- Metrics: `price.fetch` (tags: outcome = ok|cached|error|limited), `price.fetch_ms`, `faucet.request` (outcome).

- [ ] **Step 1:** tests (stubbed fetch):
  - the cache hit returns the same `messageHex` within 400 ms
  - `notBeforeUs` forces a refetch
  - an upstream 401 → 502 with a generic body that doesn't contain the key (assert the key string is absent from the body)
  - the faucet rejects a bad pubkey with 400
  - `metric` is called with the expected names (mock `@vercel/functions`)
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** implement with `@perpathon/client/server`, reading `PYTH_API_KEY` from `process.env` inside the handler only.
- [ ] **Step 4:** PASS. `grep -r PYTH_API_KEY app/.next/static` after `npm run build -w app` returns nothing.
- [ ] **Step 5:** commit `feat(web): price and faucet API routes with metrics`.

### Task 4: Data hooks, race maths and the transaction helper
**Files:**
- Create:
  - `app/lib/race.ts` (pure)
  - `app/lib/hooks/{useLeagues,useLeague,useChainClock,usePrices,useUsdcBalance}.ts`
  - `app/lib/tx.ts`
  - `app/test/race.test.ts`, `app/test/tx.test.ts`

**Interfaces (produces):**
- `race.ts`:
  - `equityOf(slot, marks)`
  - `rankSlots(league, marks): RankedRow[]`, where `RankedRow` = `{ slot, bib, owner, chips, changePct, stageVolume, active, status: 'safe'|'below'|'idle'|'out'|'survivor', cutBefore }`
  - `cutLineIndex(league, marks)`
  - `liquidationPrice(slot, market, marks, maintBps)`
  - `leverageAfter(slot, trade, marks)`
  - `stageNotionalNeeded(slot)`

  These mirror the program's rules exactly: idle (stage notional < 10,000 chips) are cut first, then the bottom 25% (at least 1, at least 1 survivor kept, ties to the earlier joiner).
- `useLeague(pk)`: polls every 2 s (or account websocket where available) and returns `{ league: LeagueView, marks, now }`.
- `useChainClock()`: the cluster clock offset, from the clock sysvar.
- `usePrices()`: polls `/api/price` every 2 s for display.
- `tx.ts`: `sendPriced(build: (u: ProUpdate) => TransactionInstruction[], { wallet, connection, notBeforeUs?, retries })` fetches `/api/price`, builds, asks the wallet to sign, sends and confirms with tolerant polling. On error 6000 it refetches and retries. It returns `{ signature }` or throws `UserFacingError` (message copy defined here).

- [ ] **Step 1:** tests:
  - `rankSlots` reproduces the program's cut on the Plan 1 `idle_and_bottom_quarter_cut` scenario numbers
  - `liquidationPrice` for a 19x long SOL at 100 (cash = notional/19, maintenance 5%) is ≈ 99.72, i.e. `100·(18/19)/0.95`; for 5x it is ≈ 84.21
  - `sendPriced` retries once on a 6000 error and surfaces "Prices moved, try again" after the retries (stub the wallet and connection)
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS.
- [ ] **Step 5:** commit `feat(web): race maths, chain hooks and priced transaction helper`.

### Task 5: Lobby page and the create-race flow
**Files:**
- Create: `app/app/page.tsx`, `app/components/lobby/{Hero,NextRaceCard,HowItWorks,RacesTable,GetStarted,CreateRaceDialog}.tsx`, `app/test/lobby.test.tsx`

**Behaviour (from the Lobby artboard):**
- hero "Outlast the market." with the canvas copy
- next-race card: the nearest REGISTRATION league with a countdown, "Join for 10 mUSDC"
- "How a race works": 4 steps
- races table: live / starting / finished, from `fetchAllLeagues`, each linking to `/league/[pk]`
- a "Get started" strip: test USDC via `/api/faucet`, plus a devnet SOL link to faucet.solana.com
- **CreateRaceDialog:**
  - presets: Sprint (600 s × 4) and Marathon (86,400 s × 4); a start in N minutes
  - both presets use max leverage 20x and **maintenance 250 bps** (ruling R35: at 500 bps a 19x position is liquidated by a 0.28% move, versus about 2.8% at 250 bps). The other params are the plan defaults: buy-in 10 mUSDC, cut 2500 bps, creator fee 500 bps
  - random u64 `league_id` (crypto.getRandomValues)
  - market budget 0.32 SOL
  - sends `create_league` and navigates to the league page
- **States:** no wallet → "Connect a wallet to join"; no mUSDC → "Get test USDC first"; no SOL → a link to faucet.solana.com.

- [ ] Steps: test (renders races from a mocked `fetchAllLeagues`, the empty state "No races yet. Create the first one.", the CreateRaceDialog validation), FAIL, implement, PASS, commit `feat(web): lobby, races list and create-race flow`.

### Task 6: League page (the race)
**Files:**
- Create: `app/app/league/[pk]/page.tsx`, `app/components/league/{RaceHeader,RaceClock,CourseLine,Leaderboard,TradeTicket,YourRace,SurvivalMarkets,CrankBar,FinishPanel,JoinPanel}.tsx`, `app/test/league.test.tsx`

**Behaviour (from the Main artboard), by state:**
- **REGISTRATION:**
  - JoinPanel: "Join for 10 mUSDC" (`join_league`)
  - registered runners list
  - survival markets open for featured slots
  - countdown to start
  - at the start time, CrankBar shows "Start the race" (`start_league`, any wallet)
- **LIVE:**
  - RaceClock counting to the next checkpoint
  - CourseLine with the runners left per checkpoint
  - Leaderboard (from `rankSlots`) with the dashed cut line, stage-volume meter, your row highlighted and statuses
  - TradeTicket: SOL/BTC/ETH (live prices from `usePrices`), Long/Short, amount in chips (min 100), leverage after the trade and liquidation price preview, fee. Submits through `sendPriced(tradeIxs)` and shows the "counts as active" hint.
  - YourRace: positions with Close (an opposite-size trade)
  - SurvivalMarkets: YES price from the pm-AMM pool, "Buy yes" / "Buy no" (swap; ensure ATAs; CU limit)
  - CrankBar:
    - when `now ≥ deadline`: "Run checkpoint" (`runCheckpointIxs` with `notBeforeUs` = deadline)
    - for liquidatable slots: "Liquidate" per row
- **FINISHED:** FinishPanel (payouts by final chips; "Claim N mUSDC" for survivors; for spectators, "Claim winnings" on resolved markets; for the creator, "Claim fee" and "Sweep"). Survival markets show the resolved side.
- **CANCELLED:** "This race was cancelled. Claim your 10 mUSDC back."
- **Phone width:** the clock and your status first, then the trade ticket, then the leaderboard (horizontal scroll).

- [ ] Steps: tests (render each state from fixture `LeagueView`s; the cut-line row appears before rank 13 of 16; the crank button appears only at or after the deadline; the claim button only for SURVIVOR), FAIL, implement, PASS, commit `feat(web): league page with live race, trading, bets and cranks`.

### Task 7: Keeper script for unattended leagues
**Files:**
- Create: `scripts/keeper.ts`, `scripts/lib/keeper-steps.ts`, `scripts/test/keeper-steps.test.ts`
- Modify: `package.json` (`"keeper": "tsx scripts/keeper.ts"`)

**Behaviour:** `npm run keeper -- [--league <pk> | --creator <pk>] [--once]` runs a loop every 3 s with tolerant RPC. Per league:
- REGISTRATION: for the first 8 joiners without a market, create the PDA/DAO ATAs, `create_spectator_market` (random id, end time > now + 300 s, else skip), and deposit 50 mUSDC (the keeper wallet is the creator)
- `start_league` at the start time
- liquidate liquidatable slots (fresh price, retry ≤ 3)
- `run_checkpoint` after the deadline (price with `notBeforeUs`)
- after FINISHED: resolve markets, then `claim_creator_fee` and sweep

Idempotent; masked logs; the steps are pure functions of `(league, now, marks)` → actions.

- [ ] Steps: tests on `planActions(league, now, marks)` for each state (no transactions), FAIL, implement, PASS, and one `--once` dry-run against devnet that prints the planned actions for the smoke league (no sends), then commit `feat: keeper for unattended leagues`.

### Task 8: Stats page, Vercel deploy and the demo checklist
**Files:**
- Create: `app/app/stats/page.tsx` (leagues, players, trades, volume from League counters, settled markets, with explorer links), `vercel.json` if needed, `docs/demo-checklist.md`
- Modify: `README.md` (web dev, env vars, deploy)

- [ ] Steps:
  1. A stats unit test on the aggregation, then implement.
  2. `npm run build -w app` passes.
  3. **User action:** `vercel login`, then link the project (root `app`, or a monorepo setting). Set the env vars `PYTH_API_KEY` and `NEXT_PUBLIC_RPC_URL` in Vercel (never in git).
  4. Preview deploy, then open the lobby and a league page on the preview URL, connect Phantom and Solflare on devnet, and do a join plus a trade.
  5. Commit `feat(web): stats page, deploy docs and demo checklist`.

---

## After all tasks
One whole-branch review (`superpowers:requesting-code-review`, most capable model) over Plan 2's range, then a single fix wave, then Sprint #1 with friends (this is Plan 3 territory: video, README, slides, submission).
