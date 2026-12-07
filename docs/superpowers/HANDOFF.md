# Perpathon: session handoff

Read this first in a new session, then the Plan 2 ledger. It replaces re-reading the old conversation.

## The project
- **Hackathon:** Solana "Perps and Prediction Markets". Submissions close **Tue 8 Dec 2026, 4:00pm ET = Wed 9 Dec, 5:00am MYT** (the user is in Malaysia, UTC+8).
- **Goal:** a podium on the main track ($50K). The PREDICT pm-AMM bounty is a bonus only, with no traction campaign.
- **Product:** Perpathon is a perps survival league. Everyone pays the same buy-in for an equal 10,000-chip stack and trades SOL/BTC/ETH perps up to 20x. At each checkpoint, idle players and then the bottom 25% are cut, and survivors split the pot. Spectators bet on survivors through pm-AMM markets that the program creates and settles itself.
- **User:** solo, some Rust, first Solana project, Windows 11 + WSL2 Ubuntu.
  - Wants: minimal interruptions, a lighter process.
  - Usage limits are tight. Keep sessions small and prefer Sonnet agents.

## Where things are
- **Spec:** `docs/superpowers/specs/2026-12-04-perpathon-design.md`
- **Plan 1** (on-chain program): `docs/superpowers/plans/2026-12-04-perpathon-program.md`. **COMPLETE.** Rulings: `docs/superpowers/decisions-plan1.md`.
  - Deployed on devnet: `2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq` (SBPFv3; the on-chain sha256 `90cb4ac3…2329` equals the local build).
  - Prices are **Pyth Pro signed messages** verified on-chain via CPI to `pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt` (devnet storage `3rdJbq…`, treasury `opsLibx…`).
  - Price windows (R33): trade ≤ 10 s old; liquidate/checkpoint ≤ 5 s old, not behind the league's `last_price_ts_us`, and checkpoint at or after the deadline.
  - A full devnet smoke passed (`npm run smoke`, phases setup/race/finish/summary).
- **Plan 2** (website + keeper): `docs/superpowers/plans/2026-12-05-perpathon-website.md`.
  - 8 tasks: client package, Next.js shell, API routes, race maths/hooks/tx, lobby, league page, keeper, stats+deploy.
  - Process: **one implementer subagent per task (Sonnet), no per-task reviewer, ONE whole-branch review at the end (Opus), then one fix wave.**
- **Ledgers** (git-ignored, local):
  - `.superpowers/sdd/2026-12-05-perpathon-website/progress.md`: Plan 2 state. **Read its tail to see the next task.**
  - Task briefs: `task-N-brief.md` (already extracted for 1–8). Reports: `task-N-report.md`.
  - Plan 1 ledger and reports: `.superpowers/sdd/2026-12-04-perpathon-program/`. Plan 2 references task-10a/10b reports there.
- **Design:** `docs/design/{league-page,lobby}.dc.html` (mockups) and the Claude Design canvas https://claude.ai/artifact/HJ7uZQMdN16mEk8DivdBJm.
  - Look: first drafted as race-day signage (navy and yellow, Big Shoulders). Since 7 Dec the site uses the "Midnight" design: near-black ground, gold accent, Cormorant Garamond display, Inter, JetBrains Mono numbers; light mode is the same layout on white (8 Dec). The mockups in `docs/design/` are the first draft and no longer match the look.

## Environment rules (agents need these in their prompts)
- **Program build/test** only via `MSYS_NO_PATHCONV=1 wsl.exe -d Ubuntu-24.04 -- bash -lc 'cd /mnt/c/Perpathon && ./scripts/build.sh'` (or `./scripts/test.sh -p perpathon`). /mnt/c is root-owned, so builds go to `~/perpathon-target`. Agave 4.x is used via `scripts/lib/agave.sh`, since plain `solana` may still be 3.1.10.
- **Node:** Node 24 + npm on Windows from Git Bash in `/c/Perpathon`. Workspaces are `packages/*` (`@perpathon/client`) and `app` (Next.js 16.5). `npm install -w app <pkg>` crashes, so edit `app/package.json` by hand and then `npm install`. `npm run lint -w app` is broken (TS 7 hoisting; deferred).
- **Checks:** `npm test -w @perpathon/client`, `npm test -w app`, `npm run build -w app`, root `npm run typecheck`, `npm run test:scripts`.
- **Secrets** in `.env` (git-ignored): `HELIUS_RPC_URL`, `PYTH_API_KEY` (Pyth Pro; server-only), `KEYPAIR_PATH`. Never print, log or commit them. Never send them to the browser.
- **Deploy wallet** `8Jzxf7x5xLJdHoaixebNLokBJ9Gu6MCN3mVPGFDPEX1w`, about 8.9 SOL devnet. Program upgrades: `scripts/deploy.sh [--extend N]`.
- **Commits:** Windows git from Git Bash. End messages with a blank line, then `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Branch `feat/perpathon-mvp`. No push or deploy to Vercel without the user (it needs their login).
- **Resuming after a usage limit:** do NOT resume an old agent (expensive replay). Dispatch a fresh one with `task-N-brief.md` plus the existing `task-N-report.md` (if partial) plus `git status`.

## How to continue
1. Read the tail of `.superpowers/sdd/2026-12-05-perpathon-website/progress.md` and `git log --oneline -10`.
2. For the next task N:
   - BASE = `git rev-parse --short HEAD`
   - dispatch a Sonnet implementer: brief path, the environment rules above, the earlier task reports it depends on, and the report path
   - log a "dispatched" line in the ledger
3. After task 8: run the whole-branch review (Opus) over Plan 2's range, then one fix wave, then the user's Sprint #1 with friends.
4. Then Plan 3 (not written yet): the demo video (2:30), README, optional 6-slide deck, and submission at hackathons.solana.com.
