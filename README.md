# Perpathon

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
| `solana --version` | solana-cli 3.1.10 (Agave) |
| `surfpool --version` | 1.9.0 |
| `cargo build-sbf --version` | solana-cargo-build-sbf 3.1.10, platform-tools v1.52 |
| `rustc --version` | 1.100.1 (the repo pins 1.89.0 in `rust-toolchain.toml`; rustup fetches it on first build) |

### 2. Build and test

The repo lives on Windows, so run the scripts through WSL from PowerShell or Git Bash:

```bash
wsl.exe -d Ubuntu-24.04 -- bash -lc 'cd /mnt/c/Perpathon && ./scripts/build.sh'
wsl.exe -d Ubuntu-24.04 -- bash -lc 'cd /mnt/c/Perpathon && ./scripts/test.sh'
```

- `scripts/build.sh` runs `anchor build` (extra arguments pass through), then copies `perpathon.so`, the program keypair, `idl/perpathon.json` and `types/perpathon.ts` into `./target/{deploy,idl,types}/`. It stops if the program keypair is not the one for the program ID in `declare_id!`.
- `scripts/test.sh` runs `build.sh`, then `cargo test`: the program's unit tests and its LiteSVM integration tests in `programs/perpathon/tests/`. Extra arguments pass through to `cargo test`, e.g. `./scripts/test.sh -p perpathon --test spectator`.
- `anchor run test` runs the same script (`[scripts] test` in `Anchor.toml`). Plain `anchor test` would first run a bare `anchor build` on `/mnt/c`, so don't use it here.

Why scripts: `/mnt/c` is a root-owned mount here, so `llvm-objcopy` (the last step of `anchor build`) cannot write `target/deploy` on it ("Operation not permitted"). The scripts build into `$HOME/perpathon-target` on the Linux filesystem (override with `CARGO_TARGET_DIR`) and copy the results back. Do not run bare `anchor build` or `cargo test` on `/mnt/c`.

The program ID `2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq` comes from a program keypair backed up at `.keys/perpathon-program-keypair.json`. `build.sh` seeds it into a fresh target directory, so a `cargo clean` or a new target dir does not change the ID. Keypairs and wallets are never committed (`target/`, `.keys/` and `.env*` are git-ignored); keep a copy of that file elsewhere before deploying.

## Upgradeability

The program is deployed upgradeable on devnet, and the deploy wallet holds the upgrade authority. "No admin over outcomes" is a property of the deployed code: no instruction lets anyone, the league creator included, override a league result or a spectator market's resolution. It holds only as long as that code is the code that runs. A mainnet version would freeze the upgrade authority (`solana program set-upgrade-authority <PROGRAM_ID> --final`) or put it under a multisig.
