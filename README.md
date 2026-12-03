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

The repo lives on Windows, so from PowerShell or Git Bash run commands through WSL:

```bash
wsl.exe -d Ubuntu-24.04 -- bash -lc 'cd /mnt/c/Perpathon && <command>'
```

`llvm-objcopy` (run by `anchor build` as its last step) fails with "Operation not permitted" when its output is on `/mnt/c`, because WSL mounts that drive as root-owned. Point Cargo's target directory at the Linux filesystem instead:

```bash
export CARGO_TARGET_DIR=$HOME/perpathon-target

anchor build   # writes deploy/perpathon.so, idl/perpathon.json, types/perpathon.ts under $CARGO_TARGET_DIR
cargo test     # LiteSVM tests (the template's `[scripts] test`); needs a prior anchor build
```

The program keypair is `$CARGO_TARGET_DIR/deploy/perpathon-keypair.json`. The first build in a fresh target directory generates a new random keypair, so copy the original in before building, or `declare_id!` and `Anchor.toml` stop matching it:

```bash
mkdir -p $CARGO_TARGET_DIR/deploy
cp /mnt/c/Perpathon/target/deploy/perpathon-keypair.json $CARGO_TARGET_DIR/deploy/
anchor keys list   # must print the id in declare_id! and Anchor.toml
```

Keypairs and wallets are never committed (`target/`, `.keys/` and `.env*` are git-ignored). Back the program keypair up before you deploy.
