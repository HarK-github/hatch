# AGENTS.md

Notes for AI coding agents (and humans) working in this repo.

## Layout
- `contracts/hatch_evac`: standing evacuation orders (`arm`, `trigger`, `cancel`, `check`). The core.
- `contracts/hatch_registry`: per-protocol exit plans, pinned code hashes, a status a watcher can raise. No upgrade function.
- `contracts/hatch_guard`: one-shot guarded call (code pin + minimum received) for "Exit now".
- `contracts/mock_oracle`: SEP-40 test oracle for tests and the testnet demo.
- `contracts/hatch_shield`: OpenZeppelin smart-account policy. A wallet rule with no signer, scoped to one Blend pool, lets anyone withdraw the wallet's position back to it while the guard is armed (`arm` checks a public warning sign; the policy can't call the pool itself, since it runs inside the pool's `submit`).
- `wallet/`: a minimal OpenZeppelin smart wallet (`stellar-accounts` 0.8). Its own Cargo workspace because that crate needs soroban-sdk 28; build it with `cd wallet && stellar contract build` before the tests.
- `contracts/tests`: all contract tests. They load every contract **as Wasm** (real Blend V2 and Comet Wasm in `contracts/tests/wasm/`, Hatch's from `target/wasm32v1-none/release/`), so run `stellar contract build` before `cargo test`.
- `sdk/`: TypeScript order builder, signing and plugins (Blend, Comet).
- `keeper/`: the keeper bot (`core.ts` logic, `chain.ts` RPC, `keeper.ts` entry).
- `app/`: the web app (Vite + Stellar Wallets Kit). Static build, works from IPFS (`base: "./"`).
- `scripts/`: testnet scripts (S1 spike, keeper e2e, registry setup, demo scenes).
- `backtest/`: mainnet incident replay data and scripts.

## Commands
```
stellar contract build      # build all contracts to Wasm
cargo test                  # contract tests (needs the build above)
npm install
npm run test:js             # keeper unit tests
npm run app                 # web app on http://localhost:5180
npm run keeper              # keeper; HATCH_KEEPER_KEY=<stellar CLI key name>
npm run demo                # testnet demo scenes (needs the keeper running)
npm run drill -- price      # crash Storm with a vault on it (a watcher must catch it)
npm run shield-drill        # same, for a shielded smart wallet
```

## Rules
- Never commit secret keys. Testnet keys live in the Stellar CLI config (`stellar keys`), never in files.
- `deployments.testnet.json` is the single source of contract addresses for scripts, keeper and app.
- Node runs `.ts` files directly (type stripping): use only erasable TypeScript syntax (no enums, no parameter properties).
- On Windows use the GNU Rust toolchain (`rustup override set stable-x86_64-pc-windows-gnu`).
- Keep alarms fault-tolerant: a failing alarm source must evaluate to false, never revert `trigger`.
