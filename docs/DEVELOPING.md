# Developing Perpathon

How to build, test, deploy and run it. For what Perpathon is and why, see the [README](../README.md).

## Dev setup

The on-chain program is an Anchor workspace. Build and test it inside WSL (Ubuntu-24.04), not in Windows.

### 1. Toolchain (once, inside Ubuntu)

```bash
sudo apt update
sudo apt install -y build-essential pkg-config libssl-dev libudev-dev

# Solana's one-command installer (https://solana.com/docs/intro/installation):
# Rust, Solana CLI (Agave), Anchor via avm, Surfpool, Node.js and Yarn
curl --proto '=https' --tlsv1.2 -sSfL https://solana-install.solana.workers.dev | bash

# Use the Anchor CLI version the installer paired with the Solana CLI
avm use 1.1.2
```

Versions this repo was set up with:

| Tool | Version |
| --- | --- |
| `anchor --version` | anchor-cli 1.1.2 |
| `solana --version` | solana-cli 4.4.2 (Agave); `agave-install init 4.4.2` |
| `surfpool --version` | 1.9.0 |
| `cargo build-sbf --version` | cargo-build-sbf 4.5.0 (from solana-cli 4.4.2), platform-tools v1.57, `--arch v3` |
| `rustc --version` | 1.100.1 (pinned in `rust-toolchain.toml`; rustup fetches it on first build) |
| LiteSVM | 0.16 (older versions cannot load an SBPFv3 program) |

### 2. Build and test

The repo lives on Windows, so run the scripts through WSL from PowerShell or Git Bash:

```bash
wsl.exe -d Ubuntu-24.04 -- bash -lc 'cd /mnt/c/Perpathon && ./scripts/build.sh'
wsl.exe -d Ubuntu-24.04 -- bash -lc 'cd /mnt/c/Perpathon && ./scripts/test.sh'
```

- `scripts/build.sh` runs `cargo build-sbf --arch v3` (extra arguments pass through) and `anchor idl build`, then copies `perpathon.so`, the program keypair, `idl/perpathon.json` and `types/perpathon.ts` into `./target/{deploy,idl,types}/`, and the IDL and the types also into `packages/client/src/idl/` (commit them; a test of the client package fails while they differ from the build). `idls/pm_amm.json` stays at the repo root, where `declare_program!(pm_amm)` reads it; `build.sh` copies it into the package too, and the same test checks the copy is byte-identical. It stops if the program keypair is not the one for the program ID in `declare_id!`.
- `scripts/test.sh` runs `build.sh`, then `cargo test`: the program's unit tests and its LiteSVM integration tests in `programs/perpathon/tests/`, which load the same SBPFv3 `perpathon.so` that is deployed. Extra arguments pass through to `cargo test`, e.g. `./scripts/test.sh -p perpathon --test spectator`.
- `anchor run test` runs the same script (`[scripts] test` in `Anchor.toml`). Plain `anchor test` would first run a bare `anchor build` on `/mnt/c`, so don't use it here.

Why scripts: `/mnt/c` is a root-owned mount here, so `llvm-objcopy` (the last step of `anchor build`) cannot write `target/deploy` on it ("Operation not permitted"). The scripts build into `$HOME/perpathon-target` on the Linux filesystem (override with `CARGO_TARGET_DIR`) and copy the results back. Do not run bare `anchor build` or `cargo test` on `/mnt/c`.

The program ID `2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq` comes from a program keypair backed up at `.keys/perpathon-program-keypair.json`. `build.sh` seeds it into a fresh target directory, so a `cargo clean` or a new target dir does not change the ID. Keypairs and wallets are never committed (`target/`, `.keys/` and `.env*` are git-ignored); keep a copy of that file elsewhere before deploying.

## Devnet

| | |
| --- | --- |
| Program ID | `2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq` (`config/devnet.json` `perpathonProgramId`) |
| pm-AMM | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` |
| Collateral | mUSDC `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` (faucet: `npx tsx scripts/faucet.ts <pubkey>`) |

`.env` (git-ignored, see `.env.example`) holds `HELIUS_RPC_URL`, `KEYPAIR_PATH` (the deploy and creator wallet) and `PYTH_API_KEY` (see Pyth Pro below). Install the script dependencies once with `npm install` (Node 24, on Windows).

### The client package and the offline tests

The instruction builders, PDAs, account decoding, the committed IDLs and the Pyth Pro fetch live in `packages/client` (`@perpathon/client`, an npm workspace shipped as TypeScript source). It is browser-safe: no `fs`, `dotenv`, `process.env` or `import.meta.dirname`, and the IDLs are committed under `src/idl/`, not read from `target/`. `@perpathon/client/server` has the Pro fetch, which takes the key as an option. `scripts/lib/client.ts` and `scripts/lib/pyth.ts` are thin Node wrappers over it (config and `.env`, keypair files, the faucet, the cluster clock, sending transactions). `npm test -w @perpathon/client` (vitest) checks the builders against the IDL and against Anchor's own output, the ed25519 layout against Pyth's SDK, the Pro retries, and that the package bundles for a browser.

`npm run test:scripts` (Node's test runner through `tsx`) runs `scripts/lib/retry.test.ts` with a stubbed `fetch` and connection: no network, no key, no SOL. It covers the Pyth Pro request retries (network errors, 5xx and 429 are tried again up to 3 tries, a 4xx is not), the transaction confirmation (failed status reads are tried again, 5 in a row at most, until the blockhash expires) and the masking of the RPC URL and the keys. `npm run typecheck` checks the types of the scripts and of the client package.

### Pyth Pro prices

`trade`, `liquidate` and `run_checkpoint` take a signed Pyth Pro price (R30): the client fetches a Solana-format update, puts an ed25519 verify instruction right before the program instruction, and passes the message as the instruction's last argument (`price_message`). The program has the pinned Pro program verify it and reads the marks of SOL (feed 6), BTC (1) and ETH (2) from what was verified.

1. Get a Pro access token at [app.pyth.com](https://app.pyth.com) and put it in `.env` as `PYTH_API_KEY`.
2. **Server-side only.** The key goes to `POST https://pyth-lazer.dourolabs.app/v1/latest_price` as a bearer token from scripts, the keeper and backend routes. Never put it in frontend code or a `NEXT_PUBLIC_` variable (Pyth's rule). The scripts mask it in their output.
3. `npm run read-prices` fetches one update and prints the three prices, the update's age and checks that the pinned Pro accounts exist on the cluster. It exits 1 if a request fails, the update is older than 5 s or a pinned account is missing.

How the scripts use it (`scripts/lib/pyth.ts`, `scripts/lib/client.ts`):

- `fetchProUpdate()` makes one request and returns a serialisable `ProUpdate` (`{ messageHex, timestampUs, prices, feeds }`; `marksE6(update)` gives the exact marks and `messageBytes(update)` the signed bytes). Scripts fetch only when a transaction needs a price, right before sending it; there is no polling.
- `tradeIxs(update, args)`, `liquidateIxs` and `runCheckpointIxs` are pure and return `[ed25519Ix, programIx]`. The verify instruction's offsets point into the program instruction's own data (`message offset = data length - message length`), and it must sit directly before the program instruction. Compute-budget instructions go before the pair (`precedingIxs`). All three fit the default 200k compute limit.
- `fetchProUpdate` tries a request up to 3 times on a network error, a 5xx or a 429 (never on a 4xx such as a refused key). `sendPriced` fetches a fresh update before every send and, on `StalePrice`, fetches again and retries (3 times; a trade once).
- Windows the program enforces: a trade price is at most 10 s old and at most 10 s behind the league's newest; a liquidation or checkpoint price is at most 5 s old and not behind the league's newest; a checkpoint price is also stamped at or after the checkpoint's deadline, so it is fetched after the deadline.
- Every price transaction carries one ed25519 signature, so its base fee is 10,000 lamports, plus the 1-lamport Pro fee the signer pays to the treasury.
- The pinned Pro accounts (`config/devnet.json` `pythPro`, and in the program's IDL): program `pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt`, storage `3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL`, devnet treasury `opsLibxVY7Vz5eYMmSfX8cLFCFVYTtH6fr6MiifMpA7`. Mainnet's treasury is a different account, so a mainnet build changes `PYTH_PRO_TREASURY`.

### Deploy

```bash
wsl.exe -d Ubuntu-24.04 -- bash -lc 'cd /mnt/c/Perpathon && ./scripts/build.sh && ./scripts/deploy.sh'
solana program show 2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq -u d
```

`scripts/deploy.sh` runs `solana program deploy target/deploy/perpathon.so --program-id target/deploy/perpathon-keypair.json` through the `HELIUS_RPC_URL` in `.env` (it never prints the URL). The upgrade authority is the wallet of the Solana CLI config. The program needs about 1 SOL of programdata rent, plus a buffer of the same size that is refunded. A failed deploy leaves its buffer behind: `solana program close --buffers -u d` gets the SOL back.

A larger `.so` needs no manual step: `solana program deploy` of Agave 4.4.2 extends the program's data account itself (`--no-auto-extend` turns that off). `./scripts/deploy.sh --extend <bytes>` runs `solana program extend` for that many bytes first, which only matters for headroom, and the loader trims the data account to the new `.so` on the upgrade and refunds the rest (the Pro verification took the program from 318,760 to 357,032 bytes: it was extended by 60,000 by hand first, and after the deploy the length was 357,032 again). Everything the script prints from the Solana CLI, errors included, goes through a filter that hides the RPC URL and any `api-key=` value. Check the result: `solana program dump <id> out.so -u d` and compare its sha256 with `target/deploy/perpathon.so`.

Devnet (Agave 4.4/4.5) accepts new programs only as SBPFv3, in the newer ELF format; an SBPFv0 upload is rejected in the last step of the deploy with `Detected sbpf_version required by the executable which are not enabled`. So the program is built and deployed with the Agave 4.x Solana CLI (solana-cli 4.4.2; `cargo-build-sbf` 4.x defaults to `--arch v3` with platform-tools v1.57), which `scripts/lib/agave.sh` puts on PATH if it is installed but not active. `build.sh` stops unless the `.so` is SBPFv3 (ELF `e_flags` 3). It calls `cargo build-sbf` directly because anchor-cli 1.1.2 always passes `--tools-version v1.52`, which cannot build v3. The tests need LiteSVM 0.16 (Agave 4.x), which in turn needs a newer host Rust than the 1.89.0 the repo started with, so `rust-toolchain.toml` pins 1.100.1.

### Run the smoke test

`scripts/smoke.ts` runs a 3-player league with two spectator markets through every instruction on devnet, with every transaction printed as an explorer link, and ends with a summary table (league status, each slot's status, final chips and payout, both markets' resolved side, SOL and mUSDC spent). It exits 0 only if the league is FINISHED, the idle player is CUT, a SURVIVOR was paid and both markets settled the way the league state implies.

It keeps its player keypairs (`.keys/smoke-player-{A,B,C}.json`) and progress (`.keys/smoke-state.json`) in the git-ignored `.keys/`, and checks the chain before each step, so a phase can be run again after a failure.

```bash
npx tsx scripts/smoke.ts --phase setup      # no prices needed
npx tsx scripts/smoke.ts --phase preflight  # one Pyth Pro fetch, under 5 s old? exit 2 if not
npx tsx scripts/smoke.ts --phase race       # start, trade, a liquidation probe, the spectator's swap
npx tsx scripts/smoke.ts --phase finish     # checkpoints, claims, creator fee, markets, sweep
npx tsx scripts/smoke.ts --phase summary    # the summary table of the latest league, read from the chain; sends nothing
npx tsx scripts/smoke.ts                    # all of the above
```

- **setup** funds the three players with 0.05 SOL and mUSDC from the faucet (the deployer gets mUSDC too), creates a league (buy-in 10 mUSDC, start in `--start-in` seconds, default 600, and the league must end at least 360 s from now or pm-AMM refuses its markets; `--interval` seconds per stage, default 180; `--checkpoints`, default 2; 0.1 SOL market budget; 20x, 25% cut, 5% fee), joins the players, creates spectator markets for slots 0 and 1 during registration, and has the deployer put 50 mUSDC of liquidity into each.
- **race** waits for the start time, calls `start_league`, then trades the first stage: player A goes long SOL and player B short BTC with 10,500 chips of notional each (a stage counts as active from 10,000), player C stays idle and buys YES on slot 0's market. Every trade fetches a Pro update first. It then sends `liquidate` for slot 0, which must be refused with `NotLiquidatable` (both traders sit at about 1x): that error comes after the Pro verification, so it checks the liquidate wiring without liquidating anyone.
- **finish** runs each checkpoint when it is due, with a Pro price fetched after the deadline (trading again in the next stage), then claims, `claim_creator_fee`, `resolve_spectator_market` for both slots and `sweep_market_authority`. Expected: player C and one of A and B are CUT, the other is the SURVIVOR and takes the pot less the creator fee, and the survivor's market settles YES, the other NO. It needs the race to have run, and it marks the league done only when the league is FINISHED. If it dies after a checkpoint, running it again makes the trades of the stage that checkpoint opened before waiting for the next one (as long as the stage is not over).
- **summary** reads the league, both markets and the market authority from the chain and prints the table, with the payouts and the creator fee worked out from the league's state (not from what a run wrote down), so it is the same after a crash. It exits 1 unless the league is FINISHED, the idle player is CUT, a SURVIVOR was paid, the creator fee was claimed, the market authority was swept and both markets settled the way the league state implies.

**Race and finish need `PYTH_API_KEY`.** Before spending anything they fetch one Pro update and stop with exit code 2 if the request fails or the update is 5 s old or more (the same check as `--phase preflight`; `npm run read-prices` shows the prices). Setup needs no prices, so it can run first.

### The keeper

`scripts/keeper.ts` keeps leagues running without anyone at the keyboard. Every 3 s it reads the chain (the cluster clock, not the local one), plans what each league needs and sends one transaction per league per pass, re-reading before the next:

- REGISTRATION: the mUSDC accounts that swaps need, then a spectator market for each of the first 8 joiners (only when it would end more than 300 s from now) with 50 mUSDC of liquidity from the keeper wallet; `start_league` at the start time.
- LIVE: `liquidate` for runners below maintenance and `run_checkpoint` at its deadline, each with a Pyth Pro price fetched right before the send (a refused price is tried again with a new one, at most 3 times).
- FINISHED: settle the markets, then `claim_creator_fee`, then `sweep_market_authority`. Only the creator wallet can make markets, claim the fee and sweep; anyone's league still gets started, liquidated, checkpointed and settled.

```bash
npm run keeper -- --league <pk> --once          # DRY RUN of one pass: prints the plan, sends nothing
npm run keeper -- --league <pk> --send          # keep that league running until it is done
npm run keeper -- --send                        # keep every league the keeper wallet created running
npm run keeper -- --creator <pk> --send         # cranks only (the wallet is not that creator)
```

Nothing is sent without `--send`. It spends the `KEYPAIR_PATH` wallet's SOL (fees) and mUSDC (50 per market); Ctrl-C stops it after the transaction in flight. Logs hold public keys, action names and signatures only. The pure planning is `scripts/lib/keeper-steps.ts`, tested without a network by `npm run test:scripts`.

## Website

The Next.js app (`app/`, Next 16, Tailwind 4, the wallet adapters for Phantom and Solflare) reads the chain straight from the browser and keeps no database. Pages: `/` (the lobby), `/league/<pk>` (a race: join, trade, crank, survival markets, claims) and `/stats` (every race's counters and the settled markets, refreshed every 30 s). Two route handlers: `/api/price` (one signed Pyth Pro update, shared for 400 ms, 20 requests per 10 s per IP) and `/api/faucet` (a proxy to PREDICT's public devnet mUSDC faucet; it needs no key and the faucet allows about one request per wallet per hour).

```bash
npm install                          # once, at the repo root (npm workspaces: app, packages/client)
cp app/.env.example app/.env.local   # then fill in what you need, see below
npm run dev -w app                   # http://localhost:3000
npm test -w app                      # vitest; `npm run build -w app` builds it, `npm run typecheck` checks all packages
```

Next reads `app/.env.local`, not the root `.env` (that one belongs to the scripts and the keeper). Without any variable the app runs against devnet's public RPC (through its own `/api/rpc` relay) and everything works except prices: trades, liquidations and checkpoints need `PYTH_API_KEY`.

### Environment variables

| Name | Read by | Secret? | Needed? |
| --- | --- | --- | --- |
| `RPC_UPSTREAM_URL` | `/api/rpc` only (`app/lib/server/rpc-relay.ts`) | **Yes. Server only.** The URL holds the provider's API key; use a key of its own, not the one the keeper uses, so it can be revoked alone. Mark it Sensitive on Vercel. | Recommended. The browser's connection goes to `/api/rpc` on the site itself, which relays an allowlist of calls to this URL. Unset, the relay uses `https://api.devnet.solana.com`, which answers 429 under load. |
| `NEXT_PUBLIC_RPC_URL` | the browser bundle (`app/lib/env.ts`), inlined at build time | **No: public.** Anyone can read it in the page source. | Leave it unset. If set, the browser skips the relay and talks to that URL directly, so it must be a throwaway key. A change needs a new deploy. |
| `PYTH_API_KEY` | `/api/price` only (`app/lib/server/pyth.ts`) | **Yes. Server only.** Never `NEXT_PUBLIC_`. | Required for any trade, liquidation or checkpoint. Without it `/api/price` answers 502 and the log says `PYTH_API_KEY is not set`. |
| `PYTH_PRO_REST_URL` | `/api/price` only | No | Optional. Default `https://pyth-lazer.dourolabs.app/v1/latest_price`. |
| `HELIUS_RPC_URL`, `KEYPAIR_PATH` | scripts and the keeper (root `.env`) | **Yes** | Not read by the app. Never set them on Vercel. |

The faucet route has no variable. `app/test/no-secrets-in-client.test.ts` fails if a secret name reaches client code or if a `lib/server/*` file lacks `import "server-only"`; after a build, `grep -rE "PYTH_API_KEY|HELIUS_RPC_URL|RPC_UPSTREAM_URL|KEYPAIR_PATH" app/.next/static` must print nothing.

**The RPC relay.** `/api/rpc` answers only a page of this site (Origin or Sec-Fetch-Site), one JSON-RPC call at a time (8 KB at most), and only the eight methods the app calls: `getAccountInfo`, `getMultipleAccounts`, `getBalance`, `getLatestBlockhash`, `getBlockHeight`, `getSignatureStatuses`, `getProgramAccounts` (Perpathon's own accounts, with a filter) and `sendTransaction` (only a transaction with a Perpathon or pm-AMM instruction). Each address gets 100 calls per 10 s (10 program scans of those), everyone together 500. The call sent to the provider is rebuilt from the checked parts with no header of the caller's, and the provider's URL, host and key are scrubbed from whatever comes back; a failing provider is reported as a generic 502 or 504. The Origin check stops other websites from using the relay, not a script that sets the header, so the allowlist and the limits are what hold against a script. The limits are per server instance.

### Deploy on Vercel

One Vercel project, **Root Directory `app`**. The app imports the workspace package `@perpathon/client` from `packages/`, outside that directory, so the project setting **Include source files outside of the Root Directory in the Build Step** must stay on (it is the default for projects created after August 2020). Vercel finds `package-lock.json` at the repo root, installs the workspaces from there and runs `next build` in `app/`; no `vercel.json` is needed, and the defaults stay: Framework Preset Next.js, Build Command `next build`, no Output Directory override. A clean clone with `npm ci` at the root followed by `npm run build -w app` (or `npm run build` inside `app/`) passes, so what Vercel builds is what builds here.

1. `npm i -g vercel`, then `vercel login`.
2. From the repo root: `vercel link`. Create a new project (say `perpathon`) and answer `app` to "In which directory is your code located?". The CLI writes `.vercel/` (git-ignored).
3. In the dashboard (Settings > Environment Variables) add `PYTH_API_KEY` and `RPC_UPSTREAM_URL` (mark both Sensitive) for Production and Preview, then Settings > General > Node.js Version: 24.x.
4. `vercel` from the repo root makes a Preview deployment and prints its URL; `vercel --prod` makes the production one. Preview URLs sit behind Vercel Authentication by default (Settings > Deployment Protection), so friends need the production domain or protection switched off.
5. Check it: open `<url>/api/price` (JSON with `messageHex` and three prices), then follow [demo-checklist.md](demo-checklist.md).

If the build fails with `Can't resolve '@perpathon/client'`, the install did not run at the repo root: set the project's Install Command to `cd .. && npm ci`.

### Run a Sprint

A Sprint is 4 checkpoints, 10 minutes apart. Create it on the website with the same wallet as the keeper's `KEYPAIR_PATH` (import that keypair into Phantom or Solflare), because only the creator wallet can make survival markets, claim the creator fee and sweep. Then start the keeper during registration (markets are not created once a race is live) as described in The keeper above: `npm run keeper -- --league <pk> --once` for a dry run, `npm run keeper -- --league <pk> --send` to run it. [demo-checklist.md](demo-checklist.md) has the full check of the deployed site and the shot list for the demo video.

## Upgradeability

The program is deployed upgradeable on devnet, and the deploy wallet holds the upgrade authority. "No admin over outcomes" is a property of the deployed code: no instruction lets anyone, the league creator included, override a league result or a spectator market's resolution. It holds only as long as that code is the code that runs. A mainnet version would freeze the upgrade authority (`solana program set-upgrade-authority <PROGRAM_ID> --final`) or put it under a multisig.
