# Hatch: detailed build plan

Ordered by risk: prove the parts that could kill the idea first, then build.

## 0. Facts verified (2026-12-22, from source code and live RPC)

### Soroban and the network
| Fact | Source | What it means for Hatch |
|---|---|---|
| Auth entries bind the exact call tree and arguments; the real call path must match | Stellar authorization docs | A signed order can only ever run `trigger` → `pool.submit` with the signed args |
| `signature_expiration_ledger` must be ≤ current ledger + `maxEntryTTL`; nonces are single-use | `rs-soroban-env` `auth.rs` | Orders last at most ~180 days, then the user renews; an order fires at most once |
| Mainnet `maxEntryTTL` = 3,110,400 ledgers | Mainnet RPC, config setting 10 | ~180 days |
| Ledgers close every ~5 s; RPC keeps 120,960 ledgers (7 days) of events | `getHealth` on testnet and mainnet RPC | Keeper reacts per ledger; history beyond 7 days needs our own indexer (we don't need it) |
| Network is on protocol 30, RPC 30.0.1; latest `soroban-sdk` is 30.1.0 | `getVersionInfo`, crates.io | Build against `soroban-sdk` 30.x |
| `Address::require_auth_for_args(args)` authorizes a chosen subset of args | `soroban-sdk/src/address.rs` | **Solves keeper payment (D1):** the keeper address can be an unsigned argument |
| `Address::executable()` returns `Wasm(hash)`, `StellarAsset` or `Account`. The hash is reliable for the contract called next, if no other call happens in between. It says nothing about storage written by earlier code | `soroban-sdk/src/address.rs` docs | `CodeChanged` works if checked right before the call; see risk R6 |
| Contracts can run code through an executable reference (CAP-85 fleet upgrades): the reference owner can change many contracts' code at once | `soroban-sdk/src/deploy.rs` | One upgrade can change a whole fleet; `CodeChanged` must catch it (spike S4) |
| JS `authorizeEntry(entry, signer, validUntilLedgerSeq, passphrase)`; `validUntil` is exclusive | `js-stellar-base/src/auth.js` | The app signs the entry from simulation; wallets do the same through `signAuthEntry` |
| Soroban RPC (testnet, mainnet) and Horizon allow cross-origin requests | `OPTIONS` preflight checks | The web app reads the chain directly, no backend needed |

### Wallets (from Stellar Wallets Kit and Freighter source)
| Fact | What it means |
|---|---|
| `signAuthEntry` is supported by Freighter (the kit now names its module "Varial"), xBull, Hana, OneKey and WalletConnect | These users can sign standing orders |
| `signAuthEntry` is **not** supported by LOBSTR, Albedo, Rabet, Ledger or Trezor (the kit throws "does not support") | These users can't sign standing orders yet; they can still use manual exits. Listed in Limitations |
| Freighter injects into pages through a content script matching `<all_urls>`. That pattern covers http, https and file URLs, but not other extensions' pages, and file URLs only if the user enables "Allow access to file URLs" | **A Hatch browser extension could not ask Freighter to sign.** So the client is a web app, not an extension (section 4) |

### Blend V2 (`blend-contracts-v2`)
| Fact | Source | What it means |
|---|---|---|
| `submit(from, spender, to, requests)`; `spender.require_auth()`, plus `from` if different | `pool/src/contract.rs` | With all three = owner, one signature covers it |
| Request types: Supply 0, Withdraw 1, SupplyCollateral 2, WithdrawCollateral 3, Borrow 4, Repay 5… | `pool/src/pool/actions.rs` | Orders use 1 and 3 |
| Withdraw caps the amount at the user's balance, then requires utilization < 100% | `apply_withdraw` | A huge amount means "everything"; but if borrowers took the liquidity, the whole withdraw reverts (see tranches) |
| `to_b_token_up` uses `fixed_div_ceil`, which retries in i256 when i128 multiplication overflows | `soroban-fixed-point-math/src/i128.rs` | `i128::MAX` as "withdraw everything" likely works; spike S2 confirms |
| Withdrawals are allowed in **every** pool status; only borrowing (non-active) and supplying (frozen) get blocked | `Pool::require_action_allowed` | An exit still works after the pool goes on-ice or frozen |
| Status: 0/1 active, 3 on-ice, 5 frozen; backstop queue-for-withdrawal over 30%/50%/60%/75% moves it | `pool/src/pool/status.rs` | `PoolStatus` alarm reads `get_config().status` |
| Backstop withdrawals are queued for 17 days (`Q4W_LOCK_TIME`) | `backstop/src/constants.rs` | Backstop depositors can't exit fast; out of scope |
| `get_config()` returns the pool's `oracle` | `pool/src/storage.rs` | `OracleJump` reads **the same oracle the pool uses** |
| Testnet deployment exists: pool factory V2, backstop V2, a `TestnetV2` pool, a mock oracle, Comet | `blend-utils/testnet.contracts.json` | Spike S5 starts from these addresses |
| The repo already tests against a mainnet ledger snapshot (`Env::from_ledger_snapshot_file`) | `test-suites/src/snapshot.rs` | Replay pattern exists; `stellar snapshot create --address … --ledger …` builds one (S7) |

### Comet (`comet-contracts-v1`)
| Fact | What it means |
|---|---|
| `get_balance(token)` (recorded reserve), `get_total_supply()`, `get_tokens()`, `get_normalized_weight(token)` | `AmmLoss` can compute pool value per LP share on-chain |
| `exit_pool(pool_amount_in, min_amounts_out, user)` | The exit for LP holders; `min_amounts_out` doubles as minimum received |
| `set_freeze_status(bool)` exists | A frozen Comet pool is another status signal |

### Reflector
| Fact | Source | What it means |
|---|---|---|
| Every price update emits an event with topics `["REFLECTOR", "update"]` and all new prices | `oracle/src/events.rs` | The keeper subscribes to this and re-checks only affected orders |
| Reads: `lastprice(asset)`, `prices(asset, records)`, `price(asset, ts)`, `decimals`, `resolution` | `pulse-contract/src/lib.rs` | `OracleJump` compares the last two rounds |

### YieldBlox timing (Horizon, Stellar Index)
- 00:20:27 the bad oracle round is accepted → 00:20:50 first borrow (14k USDC) → 00:22:09 borrow 1M USDC → 00:24:27 borrow 61.25M XLM.
- The pool's oracle adapter refused the first bad round (00:15:22) and accepted the repeat (00:20:27).
- So the watch point matters: an `OracleJump` on the **raw Reflector feed** fires at 00:15:22 (~5.5 min before the first borrow); one on the **pool's adapter** fires at 00:20:27 (~23 s). The app suggests both.

## 1. Spikes: prove these first (each ends in a passing test or a testnet tx)
| # | Question | Done when | If it fails |
|---|---|---|---|
| S1 | Can a **keeper** submit a user's pre-signed entry for `hatch_evac.trigger` → `pool.submit`, with the root using `require_auth_for_args((id,))` and `keeper` unsigned? | Testnet tx: user signed only the entry; keeper is the source, pays the fee, gets the tip; Blend pays the user | **Idea-critical.** Fall back to S6 |
| S2 | Does `Withdraw` with `amount = i128::MAX` take the full balance after interest? | Unit test on Blend testutils | Sign balance × 2 and re-sign when the position grows |
| S3 | Can `trigger` read `prices(asset, 2)` from a SEP-40 oracle cheaply? | Unit test with a mock oracle; record CPU cost | Use `lastprice` + a stored reference price |
| S4 | Does `executable()` return the resolved Wasm hash for a contract on an executable reference, and change when the reference changes? | Unit test with two contracts on one reference | Pin the reference entry too, or drop `CodeChanged` for referenced contracts |
| S5 | Can we run a Blend V2 pool on testnet with **our** mock oracle (pool factory V2 + backstop deposit to activate)? | Pool active with XLM/USDC and a "USTRY" collateral | Use Blend testutils for the replay; testnet for a simpler demo |
| S6 | (Fallback) Smart-account policy: `__check_auth` approves `pool.submit(self, self, self, …)` only under `hatch_evac.trigger` | Unit test with a custom account | G-accounts only |
| S7 | (Stretch) Replay on a mainnet snapshot of the YieldBlox pool just before ledger 61,340,314 | Rust test loads the snapshot and fires an order | Replay on a recreated pool (S5) |
| S9 | Can `trigger` compute Comet's weighted invariant per LP share (Π balanceᵢ^weightᵢ / supply) within Soroban's CPU limit? | Unit test on a Comet testutils pool; record CPU cost | Cheaper proxy: alarm only when **every** token's balance per share fell (a normal trade raises one side) |
| S10 | Can Blend utilization be computed from `get_reserve()` exactly as Blend does (`d_supply·d_rate / b_supply·b_rate`)? | Unit test matches `Reserve::utilization` | Copy the formula from Blend with a test against its testutils |
| S11 ✅ (yes, with gaps: CLI 30.1.0 writes contract data only; code and accounts added in the test, see BACKTEST.md) | Can `stellar snapshot create` build the YieldBlox pool's state at ledger 61,340,287, and does the Blend pool run on it in a Rust test? | A test loads the snapshot and reads the pool's reserves | Snapshot at the nearest earlier checkpoint that works |
| S12 | Which source gives months of contract events and state for the alarm-history backtest? | One alarm's history computed for one pool | Daily snapshots (option 3) |
| S8 | Do Freighter and xBull sign a Hatch order through Stellar Wallets Kit, showing the user a readable tree? | Screenshots of both wallet prompts | Document which wallets work; WalletConnect as backup |

## 2. Contracts (Rust, `soroban-sdk` 30.x): `contracts/`

### 2.0 The six alarms, equal weight
Every alarm gets the same treatment: a failure it catches, what the contract reads, a spike if needed, a "fires" test, a "false alarm reverts" test, and its own demo scene. None is the headline; the pitch is "one exit, six ways to know it's time".

| Alarm | Failure it catches | Real case | What `trigger` reads on-chain | Spike | Tests | Demo scene |
|---|---|---|---|---|---|---|
| `OracleJump` | Price manipulation | YieldBlox, Feb 2026, $10.97M | `prices(asset, 2)` on the raw feed or the pool's own oracle | S3 | `fires_on_oracle_jump`, `small_move_reverts` | A |
| `CodeChanged` | Malicious or surprise upgrade (stolen admin key, fleet upgrade) | No Stellar case yet; a common DeFi loss elsewhere. On Soroban new code runs only from the next call, which leaves a gap | `contract.executable()` vs pinned hash | S4 | `fires_on_upgrade`, `same_code_reverts`, `fires_on_fleet_ref_change` | B |
| `PoolStatus` | The protocol shutting down: Blend goes on-ice or frozen when backstop depositors queue to leave | Blend's own status rules (30/50/60/75% queued) | `pool.get_config().status` | — | `fires_on_on_ice`, `active_reverts` | C |
| `Utilization` | Bank run or drain in progress: at 100% nobody can withdraw | Part of every lending drain, including YieldBlox's borrow wave | `pool.get_reserve(asset)` → utilization | S10 | `fires_above_limit`, `below_limit_reverts` | D |
| `AmmLoss` | AMM accounting bug or drain: value per LP share falls (normal trades never lower it) | Comet, Aug 2026, ~$717k, looped for ~13 h | `get_balance`, `get_normalized_weight`, `get_total_supply` vs baseline | S9 | `fires_on_drain`, `normal_swap_reverts` | E |
| `RegistryAlarm` | Anything code can't see: leaked key, bug found, frontend hijack. The protocol's team or watcher flags it | Frontend hijacks happen on Stellar (BlackWallet DNS hijack, 2018) | `registry.status(protocol)` | — | `fires_on_flag`, `revoked_watcher_cannot_flag` | F |

**Honest strength per alarm** (shown in the app next to each choice, so users pick with open eyes):
- Fully trustless, read from the failing protocol itself: `PoolStatus`, `Utilization`, `AmmLoss`, `CodeChanged`.
- Trustless, but uses the oracle the pool already relies on: `OracleJump`.
- Trusts a named key: `RegistryAlarm` (opt-in).
- Race of seconds: `OracleJump`, `Utilization`. Slow failures (minutes to hours): `PoolStatus`, `AmmLoss`, `CodeChanged`, `RegistryAlarm`.


### 2.1 `hatch_evac` (the core)
```rust
enum Alarm {
  OracleJump      { oracle: Option<Address>, asset: Asset, max_bps: u32 }, // None = pool.get_config().oracle; |p0-p1|/p1 > max_bps
  CodeChanged     { contract: Address, expected: BytesN<32> },   // executable() != expected (S4)
  PoolStatus      { min_status: u32 },                           // pool status ≥ 3 (on-ice) or 5 (frozen)
  Utilization     { asset: Address, max_bps: u32 },              // a reserve's utilization above a limit
  AmmLoss         { amm: Address, max_bps: u32 },                // pool value per LP share fell vs the baseline stored at arm (S9)
  RegistryAlarm   { registry: Address, protocol: Symbol },       // opt-in: trusts the protocol's watcher key
}
struct Order {
  owner: Address, pool: Address, requests: Vec<Request>,   // exactly what the entry signs
  alarms: Vec<Alarm>, any_of: bool,                         // fire on any one, or only when all are true
  min_out: Vec<(Address, i128)>,                            // owner must receive at least this, or revert
  tip: i128, tip_token: Address, valid_until: u32,
}
fn arm(owner, order) -> BytesN<32>      // owner.require_auth(); pulls the tip into the contract; id = sha256(order)
fn store_auth(owner, id, entry: Bytes)  // publishes the signed entry so any keeper can fire it; TTL = valid_until
fn trigger(owner, id, keeper: Address)  // owner.require_auth_for_args((id,)) — keeper is NOT signed
                                        // 1. order exists, not spent, ledger ≤ valid_until
                                        // 2. evaluate alarms (else panic AlarmNotMet)
                                        // 3. read owner balances → pool.submit(owner, owner, owner, requests)
                                        // 4. assert balance rises ≥ min_out (else panic ShortPaid)
                                        // 5. mark spent; pay tip to keeper; emit `fired`
fn cancel(owner, id)                    // owner.require_auth(); refund tip; entry becomes useless
fn check(id) -> Vec<bool>               // read-only, for keepers and the app
```
- **Keeper payment (D1, solved):** the user prepays the tip at `arm`. `trigger` authorizes only `id`, so whoever lands first names themselves as `keeper` and gets the tip once. A front-runner can steal a tip, never the user's funds.
- **Tranches:** a withdraw reverts if borrowers took the liquidity. The app arms up to three orders per position: 100%, 50%, 25%. The keeper tries the largest first. Each has its own nonce.
- **Scope v1:** supply and collateral positions **without debt**. Withdrawing collateral against a loan can fail the health check; that needs a repay step (v2).
- **Tests (each must exist):**
  - the 13 per-alarm tests in 2.0
  - `any_of_fires_on_one`, `all_of_needs_every_alarm`
  - `false_alarm_reverts`, `cannot_redirect_payout` (forged tree with `to = attacker` fails at the host)
  - `spent_order_cannot_refire`, `expired_order_rejected`, `cancel_refunds_tip`, `tip_paid_once`
  - `max_withdraw_after_interest`, `full_tranche_fails_half_succeeds_at_high_utilization`, `short_paid_reverts`
  - `withdraw_works_when_frozen`
  - replays of the two real cases: `yieldblox_replay` (OracleJump), `comet_replay` (AmmLoss); a scripted failure on our own pool for each of the other four

### 2.2 `hatch_registry`
Design choices (decided):
| Choice | Decision | Why |
|---|---|---|
| Who writes plans | **Official + community.** A protocol's own admin publishes official plans; anyone can publish an unofficial one. Official always wins; apps show the author | Covers every protocol from day one; trust stays visible |
| What it stores | Pool contracts with code hashes, exit functions, suggested alarms, the app's IPFS CID and hash, status | Enough to exit without the protocol's website |
| Who raises `status = compromised` | The admin, or a watcher key the admin can revoke, that can **only** set status | `RegistryAlarm` is opt-in because it trusts that key |
| Upgradeable? | **No.** No upgrade function; publish its hash; a v2 is a new contract | Nobody, including us, can change it |
```rust
fn register(protocol: Symbol, admin: Address)
fn publish(protocol, plan: ExitPlan)                    // admin.require_auth()
fn publish_unofficial(author: Address, protocol, plan)  // author.require_auth()
fn set_watcher(protocol, watcher: Option<Address>)      // admin only
fn set_status(protocol, status: Status, note: String)   // admin or watcher
fn plan(protocol) -> ExitPlan; fn plans(protocol) -> Vec<(Address, ExitPlan)>; fn status(protocol) -> Status
struct ExitPlan { contracts: Vec<(Address, BytesN<32>)>, exits: Vec<ExitSpec>, alarms: Vec<Alarm>, version: u32 }
```
Tests: non-admin `publish`/`set_status` revert; watcher can only `set_status`; revoked watcher reverts; unofficial never overrides official.

### 2.3 `hatch_guard` (manual exits)
```rust
fn execute(user, target, func, args: Vec<Val>, c: Conditions) -> Val
// user.require_auth(); check target's executable == c.wasm_pin; snapshot balances; invoke; assert min_in / max_out
```
Tests: `short_change_reverts`, `pin_mismatch_reverts`, happy path.

## 3. Keeper: `keeper/` (TypeScript, Node)
**Why it exists:** Stellar contracts never run on their own; something must submit `trigger`. The keeper holds no power: the contract re-checks the alarm and the entry only pays the owner.

**One program, runs anywhere:** our always-on server (primary, open source), or anyone's machine (`npx hatch-keeper`). Several keepers at once are safe and faster. Users never need to run one.

**Loop:**
1. Load open orders from `hatch_evac` storage and its `armed` / `cancelled` / `fired` events; index them by oracle + asset, pool, AMM.
2. Each ledger, call `getEvents` filtered to: Reflector `["REFLECTOR","update"]` from the watched oracles, watched pools' events, registry status changes, Hatch events.
3. For orders touched by an event, simulate `check`. Every 12 ledgers (~1 min), simulate `check` for all orders (catches utilization and code changes, which have no event).
4. If true: build `trigger(owner, id, keeper)` with the stored entry, **simulate**, submit only if it succeeds. Largest tranche first. Retry on a second RPC.
5. Races are harmless: the second submit fails because the order is spent.

Tests: submits only after a successful simulation; never resubmits a spent order; falls back to a second RPC; tries the 50% tranche when 100% simulates as a revert.

## 4. App: `app/` (web app, nothing to install)
**Why a web app, not an extension or CLI:** wallets can't sign for an extension's own pages (section 0), and a CLI needs a terminal and keys. A web app works with every wallet that can sign orders.

**Surviving a hijacked or offline website:** standing orders live on-chain and fire without any website. For manual exits, the same app is also published to **IPFS**, with its CID and hash in the registry. The app checks the registry and shows a warning if its own hash doesn't match.

Stack: Vite + TypeScript, Stellar Wallets Kit, `@stellar/stellar-sdk`, no backend.

Screens:
1. **Connect** (wallets without `signAuthEntry` get a clear "manual exit only" notice).
2. **Positions:** plugins' `findPositions` (Blend V2 first).
3. **Protect:** alarms as plain sentences ("if a collateral price jumps more than [50]% in one update"), minimum received, tip, validity (default 30 days, max ~180). User signs: `arm` (normal tx), then the order entry (wallet `signAuthEntry`), stored with `store_auth`.
4. **My orders:** live alarm state (`check`), expiry countdown, renew, cancel.
5. **Exit now:** manual exit through `hatch_guard`.
6. **Replay:** the YieldBlox timeline with the moment Hatch would fire.

## 5. Plugins: `plugins/`
```ts
interface ExitPlugin {
  id: string
  findPositions(user: string, rpc: Rpc): Promise<Position[]>
  buildExit(p: Position, share: 1 | 0.5 | 0.25): { target: string; func: string; args: xdr.ScVal[]; minOut: TokenAmount[] }
  alarmHints?(p: Position): Alarm[]   // Blend: OracleJump per collateral asset, PoolStatus ≥ 3
}
```
Order: 1. Blend V2 (5 of 6 alarms). 2. Comet (`AmmLoss`; required, not optional). 3. Stellar built-ins for manual exits only (DEX pool withdraw, cancel offers, claim claimable balances). 4. Declarative `ExitSpec` from the registry.

## 6. Demo (testnet): one scene per alarm, then trust
Same cast in every scene: **Alice** has no Hatch, **Bob** has Hatch with that scene's alarm. Each scene is ~30 s and shows the failure, the keeper's `trigger` tx, and both balances.

| Scene | Alarm | What we make happen | Bob's outcome |
|---|---|---|---|
| A | `OracleJump` | YieldBlox pattern: mock oracle reports a collateral 100×, attacker borrows | Out before the first borrow |
| B | `CodeChanged` | The pool's oracle adapter is upgraded to a version that reports fake prices | Out in the gap before the fake price is used |
| C | `PoolStatus` | Backstop depositors queue 35% for withdrawal → pool goes on-ice | Out while liquidity is still there |
| D | `Utilization` | A whale borrows the reserve toward 100% | Out at 95%, before withdrawals lock |
| E | `AmmLoss` | Comet replay (or a planted bug): tokens leave without LP burn | Out after the first loop, not the 13th hour |
| F | `RegistryAlarm` | The protocol's watcher key flags "compromised" | Out on the flag |

Then the trust scenes, shared by all alarms:
1. **False alarm:** a keeper tries Carol's order with no alarm true → reverts `AlarmNotMet`.
2. **Can't be redirected:** a forged entry with `to = attacker` fails at the host.
3. **Website down:** the IPFS copy of the app exits Alice's remaining position through `hatch_guard`.

## 6.5 Backtest: Hatch against real past events
The strongest proof is not a staged demo but **"here is what Hatch would have done on the real days"**. Two kinds of backtest:

### A. Incident replays (did it save people?)
Run Hatch's real contracts against **real mainnet state** from just before each incident.

**Data (checked 2026-12-22):**
- **Mainnet state at any past ledger:** `stellar snapshot create --address <contracts> --ledger <L>` builds it from Stellar's history archives; Blend's own tests already load mainnet snapshots with `Env::from_ledger_snapshot_file`.
- History archives publish state every 64 ledgers (checkpoints end in ledger numbers where L+1 is a multiple of 64; spike S11 confirms which ledgers work).
- **What happened, transaction by transaction:** SDF's Horizon keeps full history back to ledger **59,821,921**, so both 2026 incidents are covered.

**Method, per incident:**
1. Snapshot the pool, its oracle adapter, Reflector, the tokens and the backstop at the last checkpoint before the first warning sign.
2. In a Rust test on that snapshot: Bob arms an order with the app's **default alarms**.
3. Re-apply the real events in order (the oracle price, the borrows, the swaps), reading values from Horizon.
4. After each event, run the keeper's logic: does `check` turn true? If so, call `trigger` and record the ledger.
5. Report: the ledger Hatch fires, how many ledgers before the main loss, and what Bob's position was worth vs an unprotected depositor's.

| Incident | Snapshot ledger | What Hatch should show | Who it can't help |
|---|---|---|---|
| **YieldBlox**, Feb 22 2026 | 61,340,287 (checkpoint after the SDEX pump at 61,340,263, before Reflector's round at 61,340,315) | Raw-feed `OracleJump` fires at 61,340,315 (**56 ledgers ≈ 5.5 min before the first borrow**); pool-adapter `OracleJump` fires at 61,340,367 (**4 ledgers before**); suppliers exit at 100% instead of losing 52% (XLM) / 14% (USDC) | Nobody among plain suppliers, if the exit lands before 61,340,371 |
| **Comet**, Aug 25 2026 | Last checkpoint before the 03:51:02 loop (ledger found from the tx on Horizon) | `AmmLoss` fires after the first loop; direct LP holders exit having lost only that loop's share, not 13 hours of loops | Backstop depositors: Blend's 17-day withdrawal queue (verified) |
| **Aquarius / Ultra Stellar**, Dec 6 2026 | — | Not replayed: all lost liquidity belonged to the project's own accounts | — |

### B. Alarm history (how often would it have fired by mistake?)
Investors and judges will ask about false alarms. Run each alarm's **default threshold** over every mainnet ledger since Blend V2 launched, on every Blend V2 pool and Comet:
- count how many times each alarm would have fired
- label each firing: a real incident, a real warning sign (e.g. a pool going on-ice), or a false alarm
- result: a table **"alarm, fires, real, false, false-alarm rate per pool-year"**, and the thresholds tuned from it

**Data:** contract events (Reflector updates, pool events) and contract state over months. Soroban RPC keeps only 7 days, and Horizon doesn't serve contract events, so this needs a history source. Spike S12 picks one:
1. SDF's public Hubble dataset (BigQuery), if contract events and data are there for the needed range
2. replaying ledger metadata from history archives with our own small indexer
3. fallback: sample one snapshot per checkpoint per day and evaluate `check` on each (coarser, but cheap)

### Backtest deliverables
- `backtest/` folder: snapshot scripts, the Rust replay tests, the alarm-history script
- `BACKTEST.md`: the per-incident results and the false-alarm table, with ledger numbers anyone can check on a block explorer
- README section "Hatch on the real days" (see README)

## 7. Repo and submission checklist
- [ ] README: TL;DR, "verify it yourself" commands, Real vs Mock, Limitations (incl. unsupported wallets)
- [x] Testnet contract IDs and every demo tx link (README, `demo-result.testnet.json`)
- [x] Rust tests for all contracts (28 + the YieldBlox replay); CI running `cargo test` and keeper tests (`.github/workflows/ci.yml`)
- [x] `AGENTS.md`
- [ ] Run instructions that work from a clean clone
- [ ] Demo video
- [ ] "Built during Full Orbit" + honest AI-use disclosure
- [ ] No hidden text aimed at judges; no secrets in the repo
- [ ] KYC ready if it wins

## 8. Risks and open questions
| # | Risk | Mitigation |
|---|---|---|
| R1 | S1 fails | Smart-account policy path (S6) |
| R2 | A faster attacker beats the keeper (same-ledger attack) | Say so in Limitations; it hits `OracleJump` and `Utilization` most; the other four alarms catch slow failures |
| R3 | Liquidity gone before the exit lands | Tranches (100/50/25%); `Utilization` alarm fires earlier |
| R4 | False alarm → users exit for nothing | Opt-in alarms, conservative defaults, `any_of` / all-of; exiting early only costs yield |
| R5 | Popular wallets (LOBSTR, Ledger) can't sign orders | Manual exit still works; S6 smart accounts later; list in Limitations |
| R6 | `CodeChanged` on the pool itself: exiting calls the *new* code, which may not pay | `min_out` check reverts if underpaid; recommend `CodeChanged` on dependencies (oracle adapter, backstop); alert the user |
| R7 | Signed entries are public on-chain | By design: they can only pay the owner and only when alarms are true; thresholds become visible (privacy note) |
| R8 | Orders expire (~180 days max) | Expiry countdown, renew button, keeper can notify |
| R12 | A replay looks staged | Use real mainnet snapshots and real ledger numbers; publish the scripts so anyone can re-run them |
| R13 | The backtest shows many false alarms | That's a result too: tune the defaults from it and publish the rate honestly |
| R9 | Blend testnet setup (S5) | Blend testutils replay is enough proof; testnet for visuals |
| R10 | `AmmLoss` baseline goes stale | Fees only raise value per share, so a drop below the arm-time baseline is always a loss; renewal resets it |
| R11 | Six alarms = six chances of a false alarm | Each alarm is opt-in; the app shows each one's false-alarm risk; all-of mode for cautious users |

## 9. Next: scale the AI watcher (tier 1)

Goal: a model strong enough to stand next to Hypernative and Forta, while keeping what they don't have: every AI exit is checked on-chain by the user's own vault.

**Why the proof stays.** Without it, a vault must trust a bot that says "the AI alarmed". Bots can't steal (exits pay only the owner), but a lying bot or operator could force mass exits and start a run on a pool. The proof shows the committed model fired on the pool's real recorded history, while the model stays private so attackers can't study it. A signed alarm would only prove who said it.

**Why scaling is possible.** Groth16 verification costs the same on-chain whatever the model size. Only proving (off-chain, on our servers) grows with the model.

| Area | Now | Scaled |
|---|---|---|
| Training data | Blend history, one real attack | All Blend pools on mainnet, plus hundreds of past lending-pool exploits from other chains (public incident lists such as DeFiHackLabs) mapped to the same signals |
| Model | 64 trees, depth 4 | More and deeper trees, more signals (cash drain speed, borrow spikes, oracle gaps, borrower concentration) |
| Coverage | XLM in 3 testnet pools | Every asset in every Blend pool on mainnet |
| Proving | One prover | Several parallel provers, sized so a proof lands within a few blocks |
| Who can raise AI alarms | Hatch only | Several independent provers, or a quorum, so no single operator controls it |
| Evidence | One replay | Back-tests on dozens of real attacks: catch rate, false alarms, blocks early |

**First step: measure proving time** at 64, 256 and 1,024 trees. That number sets how big the model can get while an exit still lands in a few blocks. The public rules stay the instant first line for fast attacks; the model covers what rules don't spell out.

## 10. Later: a detector marketplace

Anyone can publish an anomaly model; each saver picks which models may get them out; every alarm still needs a proof the vault checks. This turns "only Hatch runs the AI" into a market of competing detectors. Lesson from Forta: people pay for protection that acts, not for alerts, so here a detector's alarm triggers the exit directly and its reward depends on being right.

**Already in place:** `hatch_zk` stores verifying keys by fingerprint (`model_hash`) and verifies any of them; the vault's `model_pin` lets a saver pin one model; the memory contract computes the model inputs on-chain, so every detector is judged on the same recorded history.

| Piece | Change |
|---|---|
| Publishing | `hatch_zk.register(vk, author, stake)`: open to anyone, with a stake that can be lost. Today only the admin can `propose` and `activate`, with a delay. |
| Choosing | Vault rule `models: Vec<BytesN<32>>` replaces the single `model_pin`; any listed model's proven alarm may exit. |
| Paying | On a model-triggered exit, part of the capped tip goes to the model's author, part to the watcher. |
| Track record | `Exited` records the model hash, so each detector's alarms are public. A detector is right if the pool loses share value or freezes within N hours of its alarm, wrong otherwise. Repeated false alarms forfeit stake. |
| Site | A Detectors list (author, alarms, right/wrong, stake) with a tick box per detector in the rules form. |

**Limits:** every detector uses the memory contract's inputs, so a new signal means upgrading that contract first. The scoring rule needs care: a false alarm costs savers yield, a missed attack costs their deposit.

**Order:** after section 9 (a stronger base model and measured proving times), since the marketplace's first detector should be a strong one.

## 11. Fire drills: real crashes on Hatch's own test pool

Scheduled, real attacks on a pool Hatch controls on testnet, run by a script (GitHub Action once a day or week; never a button on the site), then undone. Watchers react as to a real attack; every step is a real transaction. The site lists them under Track record → Fire drills, labelled as staged by Hatch: attack block, exit block, blocks taken, amount returned.

| Drill | What the script does | Should trigger |
|---|---|---|
| Fake price spike | Push XLM 100× in the test price feed | Public price rule |
| Pool frozen | Set the test pool's status to frozen | Public freeze rule |
| Cash drain | Test borrower takes almost all the cash | AI watcher, with a proof |
| Bad debt | Make a loan go bad so share value drops | Public share-value rule |

Measures what is still untested: exit time, several watchers racing on a real exit, a live proven AI exit. Open choice: drill a separate "Storm" pool used only for drills (recommended), or Meadow itself, which exits every vault in it.

## 12. Watchers tab with a compose builder

Today: no tab. A folded "Run your own watcher bot (optional)" box under About → Pools links a fixed `compose.yml` and four copy boxes.

**New tab `#/watchers` ("Watchers")** in the nav, signed in or not.

1. **What a watcher is**: three lines, plus the trust line: it can only ask, every vault checks the rule itself.
2. **Builder form** (runs in the browser, sends nothing anywhere):
   - Network: Testnet (default) or Mainnet (Mainnet needs your own RPC URL).
   - RPC and backup RPCs (optional, checked to be https URLs).
   - Send tips to: a wallet's public address (`G…`, checksum-checked). "Use my connected wallet" fills it in. Needs bot setting `HATCH_TIP_TO`.
   - Watch: every vault (default, adds safety for all) or only vaults owned by one address. Needs bot setting `HATCH_ONLY_OWNER`.
   - The secret key is never typed into the site. The builder writes `.env` with an empty `HATCH_BOT_SECRET=` and shows how to make a key (Stellar CLI or Stellar Lab).
3. **Live preview** of `compose.yml` and `.env` side by side, with Copy and Download buttons, and the `docker run` one-liner as an alternative.
4. **Check it's running**: the log lines to expect. Later, once watcher activity is read from the chain, "Last seen: N seconds ago" for the tip address.

**Bot changes:** `HATCH_TIP_TO` (pass that address as `keeper` in `exit`/`rebalance`; the vault pays the tip to it and needs no signature from it) and `HATCH_ONLY_OWNER` (skip other owners' vaults). Both optional; the defaults stay as today.

**Also:** the old folded box links to the tab; the fixed `/watcher/compose.yml` stays as the default file; README step 2 moves to the `.env` wording; 375 px with no overflow, Escape closes popovers. Still blocked on publishing the image (GitHub repo + CI, or a manual push).

## 13. First-time-user test (2026-12-23): fixes

A fresh agent with only the live URL (no repo, no wallet signing) explored the site. It understood the product correctly on its own. It liked the no-wallet setup with the live "What you'd sign" summary, the wallet help box, the honest YieldBlox replay, the comparison table, contract links and mobile layout. Untested: deploying, depositing, the real dashboard, running the watcher image.

**Fixes, most important first**

1. **Show it working without a wallet.** A read-only vault badged "Example" (a real testnet vault: current pool, last move, last exit, transaction links) and a "Recent watcher actions" feed read from vault events. Today nothing on the site proves the bots run.
2. **One consistent rate per pool.** The hero says Meadow earns 6.1%, the table 4.59%, the chart 4.22% (last hour). Use live data in the hero and one headline figure per pool. Explain Blend's testnet pool (shows ~237%) up front, or tuck it away.
3. **One product name; plain replay labels.** "Hatch saved instructions" vs "Autopilot public rules" reads as two products. Name the replay rows by what they had on (e.g. "Public rules only", "AI only") instead of Bob, Dana, Carol and Alice.
4. **A real YieldBlox check.** It can never say No today (it says Yes even with no pools ticked). Compute it from the chosen rules, and say No when protections are off or no pools are chosen. Reject an amount of 0 or less with a clear message. With one pool ticked, drop the "moves between pools" wording.
5. **Reviews and watcher steps.** Hide Reviews until the reviewer is running. In "Run a watcher": a `stellar` CLI install link, a "check it's running" step, and where to see a watcher's moves and tips (ties into section 12).

**Smaller**
- The Testnet tooltip in the header briefly adds a horizontal scrollbar on desktop.
- One console `ERR_TIMED_OUT` on load; find which request.
- Jargon to replace or explain: blocks, share value, bps, Groth16, memory contract.

## 14. Blind user test in Chrome (2026-12-23, localhost:5180, wallet connected)

A fresh agent with no files and no context, using the real wallet GC3W…GMSX and vault CBZY…I7JL (0 XLM, 3 past transactions), on desktop and at 375×812. It signed nothing.

**Worked:** understood within 5–10 s ("automated savings helper… your own vault"). The piggy-bank and night-guard analogies landed. The live "What you'd sign" and YieldBlox check in the Change form, the honest labels (Example, Skewed testnet rate, AI 37 blocks late), the mobile layout (no overflow), chart tooltips, compose.yml (200), the empty Add XLM message, explorer links.

**Bugs**
- **High:** "Approve in vault →" (`#/dashboard?pool=…`) changes the read-only Your rules → Pools and the Pools on your list table before anything is signed. Cancel doesn't undo it while `?pool=` is in the URL, and the toggle says "Change" instead of "Close". Read-only parts must always show on-chain state.
- **Medium:**
  - The Testnet (i) popover in the header is clipped off the right edge on desktop; right-align it like the wallet menu.
  - The Skewed-rate (i) tooltip is cut off inside `.table-wrap`, and the 3-row table shows both scrollbars.
  - The Mainnet (pending) card leaks a dev checklist (`deployments.mainnet.json`, `npm run deploy:mainnet`, `hatch_zk`, "Before real deposits…"). Switching to Mainnet from the dashboard sends the user to home.
- **Low:**
  - The chart hover tooltip overlaps the chart title.
  - "last 1 h avg: 236.03%" wraps and pushes Blend's chart down.
  - The table says "11 h avg" while the chart says "last 1 h avg".
  - X-axis "now" vs "under an hour ago", and a skipped "2 h ago".
  - The mobile anchor jumps sit flush under the sticky header (`scroll-margin-top`).
  - No Max button on Add XLM, and no copy/explorer link in the wallet menu.
  - A bare footer.
  - Console: "Failed to restore Stellar MetaMask session" timeout, from the wallet kit.

**Watcher: clear** — what it does, why it can't steal, the 0.1 XLM incentive. The live "Watcher live · checked 5s ago", pool-snapshot counts and block links.

**Watcher: unclear**
- How 100+ vaults, exit order and bot races work. Whether bots compete for tips. That exit tips are capped at 1% of the rescue.
- Anti-griefing: say plainly that `min_gain_bps`, `min_hold`, `cooldown` and `max_moves_week` stop ping-pong fee farming.
- No proof a bot checked *this* vault: timestamps show pool records only. Show the watcher address and an active-bot count.
- The AI tier says "On-chain" (the verifier exists), not whether the prover is running now; needs a heartbeat.
- Live checks and the Move bar are hidden at 0 XLM; show a preview or a rules readout.
- Chart marks: the Bot snapshot swatch is too faint, and the 6 green ticks look like axis ticks. Label them "Hourly snapshot", since they plot the hourly ring, not the per-minute records. Hover shows no block or time.
- Recent watcher work is empty with no moves in 7 days. Link at least one real past move or exit.
- No word on alerts when the watcher goes offline.

**Clarity**
- No repo link (`VITE_REPO_URL` unset), though the copy points to the repo.
- Replay: who Bob / "Saved instructions" is. Starting deposits aren't shown next to the exit totals. Why cash was left for Carol after the $10.97M drain. How a fake USTRY price drains XLM depositors in the same pool.
- No fee break-even: how small a deposit is worth 0.1 XLM per move against +0.5%/yr.
- The paused AI reviewer has a nav link, a section and a column, yet shows nothing on testnet.
- Undefined terms: XLM, Blend, testnet/mainnet, collateral, liquidation auction, bad debt, runs, value-per-share, zero-knowledge proof, single-party Groth16 setup, hatch_zk, Reflector, USTRY, raw vs pool price, bps, utilization, reserve, AI key.
- Inconsistent words: block vs ledger, watcher bot vs keeper.

**Trust verdict:** "Not real money yet… an unaudited testnet demo." Open questions: who built it, is it audited, where is the source, the worst case of a single-party Groth16 setup, why 7 days of training data and who can swap the model, the sensible deposit size after fees, a bank run at 97–100% utilization, the watcher server going down.

**Fix order**
1. The `?pool=` rules-state bug, and the Close label.
2. The Testnet popover, table tooltip and scrollbars, and the chart tooltip clearing the title.
3. Rewrite the Mainnet (pending) card for users.
4. Set `VITE_REPO_URL`; add a short Trust & security section and footer links (source, audit status, Groth16 setup note, who can change the model, contact).
5. Watcher clarity: "Hourly snapshot" ticks and a clearer swatch, a check preview at 0 XLM, the multi-vault, anti-griefing and exit-tip-cap explanation, the watcher address, and a real past bot transaction when the week is quiet.
6. A fee break-even note in the rules form, Max on Add XLM, copy/explorer links in the wallet menu, mobile `scroll-margin-top`, replay starting deposits and the cross-asset drain, one word each for block and watcher bot.

Overlaps section 13: #1 (show it working) and #5 (reviews, watcher steps).

## 15. Hardened fixes (2026-12-23)

Four read-only subagents checked every point in sections 13–14 against the code and localhost:5180, with no edits. Line numbers are for app/src/main.ts (1527 lines) unless a file is named. Cross-check decisions are marked **Decision**.

### 15A. UI bugs (all verified)

| # | Bug | Root cause | Fix | Effort |
|---|---|---|---|---|
| A1 | **High.** `?pool=` changes the read-only rules before anything is signed | One object `d` (`initialDraft` :793) feeds both the on-chain views (:1089, :1036, :1046, :1116) and the form. The pick is baked into `checked`. Cancel (:1132) only closes the form. | `d = fromRules(info.rules)` for every read-only part. `addPick` is checked against `POOLS` and set via `.checked` (so `defaultChecked` stays on-chain). `history.replaceState` drops `?pool=`. Cancel = `form.reset()` + a change event + close. The toggle is "Close" while open, with `aria-expanded`. Setup keeps `initialDraft`. | S |
| A2 | The Testnet popover is clipped on the right (measured: 685→965 on a 965px page) | `.pop` is left-anchored (style.css:64) and `#net-pop` has no `right` class (:183) | Add the `right` class (≤960px already resets it) | S |
| A3 | The skewed tooltip is clipped, and both scrollbars show | `.table-wrap{overflow-x:auto}` (style.css:116) also makes overflow-y auto | `overflow: visible`, since tables turn into cards under 1024px. Also: Escape blurs a focused `.q` tooltip | S |
| A4 | The Mainnet card shows a dev checklist; switching networks goes home | `mainnetNotDeployedCard` (:627-639); `location.hash="#/home"` (:35) | User copy: "Hatch isn't on Stellar Mainnet yet… Switch to Testnet" with a button. Delete :35. Developer notes move to the README. | S |
| A5 | Charts: the head wraps, the tooltip covers the title, "1 h" vs "11 h", skipped hours | Head text too wide (:473). `.ctip` sits above the plot (style.css:258). Different numbers. `hoursAgo` mixes `<1` with round (:461) | The tooltip becomes a full-width strip below the plot (also fixes it running off screen on mobile). `hoursAgo` rounds first, then labels. **Decision:** the head shows the pool's headline rate on its own muted line (see D1), not the last-hour figure; hourly values stay on hover. | S |
| A6 | The mobile edit-form jump lands under the header; **new:** "Run your own →" reloads home | `scrollIntoView` with no margin (:1130). `href="#run-watcher"` isn't a route (:1257, :1332) | `html{scroll-padding-top:84px}` replaces the `section.block` rule (style.css:232). The link: `preventDefault`, open the details, scroll | S |
| A7 | No Max button; the wallet menu shows the bare address; bare footer | :1075, :196, index.html | Max = balance − 2 XLM, floored. Wallet menu: Copy address (existing `data-copy`) + "See on the explorer ↗". Footer: built on Stellar and Blend · not audited, test money only · Source (when set) | S |
| A8 | Console: MetaMask restore timeout; ERR_TIMED_OUT | `defaultModules()` creates every module, and MetaMask's adapter calls `getSession()` straight away. The timeout is most likely one of the ~79 RPC POSTs on load | Optional (M): an explicit module list, adding MetaMask only if `window.ethereum?.isMetaMask`. (S): one `cached` around `contractEvents` so `reviews()` and `reviewFlags()` don't both scan | M / S |

Not verified in the browser (they need a wallet): A1 and A7.

### 15C. Safety and economics (from the contracts)

Defaults the app writes (:792, :812-824): min_gain 0.5%, min_hold 2 h, cooldown 1 h, max 3 moves a week, tip 0.1 XLM, price jump 50%, ai_exit on, **model_pin none**.

| # | Question | Answer (code) | Weakness → hardened fix | Effort |
|---|---|---|---|---|
| C1 | Ping-pong tip farming | Each move needs the realized gain over min_hold, the cooldown, and the weekly cap (hatch_vault 265-303). Worst case is max_moves × tip = **0.3 XLM a week** with defaults | A bot can push up pool B's rate by borrowing (cheap on thin testnet pools), and can use up the weekly moves, leaving a vault stuck in a worse pool. `check_rules` (379) has no limits → add tip ≤ 1 XLM, cooldown ≥ 720, max_moves ≤ 7, plus a **profit check**: expected 30-day gain ≥ 2 × tip. Mainnet default min_hold 12 h | S |
| C2 | Exit tips in the Exiting phase | **Every** Continuing call takes min(tip, 1% of that chunk). A 10,000 XLM vault drained in 10 XLM chunks pays 100 XLM | Store `exit_start` and pay `tip × got / exit_start`, so a whole exit costs at most one tip | S |
| C3 | Same-ledger races | Transactions are atomic and nothing is left half-done. The second exit gets NoPosition, the second move Cooldown. The tip goes to the first `keeper` that lands (unauthenticated, so it can be copied; the owner is unaffected) | The bot works through Exiting vaults in factory order, so the oldest are served first → shuffle each round | S |
| C4 | A run at 97–100% | **High utilization is not a public exit reason** (489-509). Once Exiting: it takes all free cash each call, deposits revert Busy, it can't be cancelled, and the rest keeps earning and keeps risk | The owner's "Withdraw everything" sends i128::MAX and likely reverts when cash is short (unverified) → cap at min(amount, cash). Add an owner-only `exit_now()`. Optional `util_exit_bps` rule (it adds to the run) | S |
| C5 | The watcher goes down | **AI exits stop completely** (only Hatch has the model and key). Reviews freeze, test-price upkeep stops, and after 1 h with no poke the price-jump and share-drop checks go blind until someone pokes. Status and code-change exits and owner withdraw still work | **README :95 is wrong** ("only wait") → fix it. Show the age of the last poke and the number of keepers. Later: a second prover host, and an owner alert | S / M |
| C6 | Leaked Groth16 setup secret | Forged alarms on real inputs can exit every ai_exit vault, repeatedly, only ever to the owner. Harm: about 0.1 XLM tip per forced exit to the forger, lost yield, and **a pool-level run** if Hatch vaults are a large share (u/(1−X)). **Equal risk:** the single deployer key can propose an always-alarm model; the testnet delay is **60 ledgers (~5 min)**, and `model_pin: none` vaults follow it | No tip on ModelAlarm exits (conflicts with §10 author payouts; revisit then). Default `model_pin` to the current hash. Admin = multisig, a longer testnet delay. Optional: no AI exit for N ledgers after a re-deposit. (L) an MPC phase 2 or a transparent setup. README decision 6 understates this → fix it | S / L |
| C7 | Model governance | `propose` is admin only and verifies at once, with live_at = now + delay. `activate` is open to anyone. No cancel, no admin rotation. `model_pin=Some(h)` skips the delay. 7 days of data = the RPC event retention | The VK's TTL is only extended at propose, so if it's archived AI exits fail → extend the TTL in `verify` | S |
| C8 | Fee break-even | Minimum deposit D_min = 0.1 / (0.005 × t): **1,043 XLM** if the gain lasts a week, **243 XLM** a month, 20 XLM a year. First year with ~17 XLM setup and 12 moves: **~3,640 XLM** | No tip cap against deposit size → the C1 profit check | S |
| C9 | Cross-asset contagion | Fake USTRY (×100 on the price feed) used as collateral to borrow 61.25M real XLM. XLM savers took the loss. Autopilot's price rule watches every reserve | — | — |
| C10 | Replay numbers | Deposits are in backtest/yieldblox-autopilot.json but never rendered (:1388, :1427). **The replay ran with tip 0, cooldown 100, max_moves 2** (yieldblox_replay.rs:371-382); with a 0.1 tip Dana gets 45.07 (99.8%). Cash stayed because XLM utilization was only ~60% after the drain; losses came at the write-off 1.5–3 h later | Show deposits, disclose the replay settings, explain why cash was left | S |

**Extra:** the factory's `All` Vec in instance storage is rewritten on every create and likely fails around 1,500 vaults (estimate) → one key per index (S). The bot's round time grows with the number of vaults (one sequential read each).

**Site wording (accurate, use as is):**
- Anti-griefing: "A bot can't bounce your money between pools to farm tips: each move needs the other pool to have really paid 0.5% a year more over the last 2+ hours, then a 1-hour wait, and at most 3 moves a week. The most moves can cost you is 0.3 XLM a week."
- Races: "If two bots act at once, the network runs one first; the other is refused and pays its own fee. Your vault is never left half-moved."
- Run: "A pool that's simply lent out isn't, by itself, a reason to exit. If an exit starts while the pool is short of cash, your vault takes whatever cash is free and watchers finish the exit as cash returns."
- Watcher down: "If Hatch's watcher goes down, the public rules still work and any watcher can trigger them, and you can always withdraw. AI exits pause until it's back, because only Hatch's watcher can make the proofs today."
- Proof setup: "Hatch ran the proof system's one-time setup alone. Anyone who got its secret could fake AI alarms, but a fake alarm can only send your money back to your wallet: you'd lose yield and up to 0.1 XLM per forced exit, never your deposit. Turning off the AI exit stops it."
- Model: "Only Hatch's admin key can propose a new AI model, and it goes live only after a public wait (5 minutes on testnet, at least a day on mainnet). We trained on 7 days of data because that's all the public Stellar RPC keeps."
- Contagion: "In a lending pool, everyone's deposits back everyone's loans. The attacker made USTRY, a small token in the same pool, look 100 times more valuable, used it as collateral, and borrowed 61 million XLM that savers had deposited. When the fake price vanished, the XLM savers took the loss, though they never held USTRY. Hatch watches every price in your pool, not just XLM's."
- Replay cash: "Even after the attacker's 61M XLM borrow, about 40% of the pool's XLM was still in cash, so the AI-only vault got everything back, even though it was 37 blocks late. In a drain that takes all the cash, late is too late."

Unverified: Blend's withdraw when cash is short, actual fees, the model and keeper count live now, and whether the image pulls.

### 15D. Content and clarity

| # | Change | Detail | Effort |
|---|---|---|---|
| D1 | One rate per pool | The hero's "6.1%" / "+0.8%" are typed into the code (:767, :769). The table uses `earned()` (:287, longest window). The chart uses the last hour (:473). → `earned()` everywhere as "X% a year" plus a muted "avg of last N h"; the column "Rate a year" in all 3 tables; "a year", never "/yr". Hero = the best live pool that isn't skewed or warned. Explain Blend's ~237% in the pools intro only when it is skewed. Move-bar tip: "A guide. Your vault compares what both pools really paid over your waiting time." | M |
| D2 | Names | "Hatch Autopilot" only in the title and brand; body text says "Hatch" (the comparison header too). Replay rows: "Raw price alarm" (an earlier Hatch design, not in this app), "Public rules", "AI alarm only", "No protection". Drop the people's names and show starting deposits. Exact strings are in the subagent report and are mirrored in C10 | S |
| D3 | The YieldBlox check (`replayCheck` :842) | Today it's always Yes (the 9,994% jump beats every option), it ignores pools, and it uses `>` where the vault uses `>=`. → No if no pools are ticked, or the amount is ≤ 0 (setup only). Yes if jump ≥ limit. Else Partly if AI is on ("37 blocks late; a faster drain could leave you short"). Else No. Downgrade to Partly if the watcher is stale (>15 min) | S |
| D4 | Amount and one-pool wording | `Math.max(0,…)` turns a negative into 0 (:807), and `deploy` with 0 still says Done (:947). → `step="any" min="1"`. `amountError`: empty / ≤0 / <1 XLM / more than balance − 20. A payback note using C8. The summary states the amount and the first pool. One pool: "With one pool on your list, watchers never move it…", and the move controls greyed out. Exit wording "by X% or more between two checks" (matches `>=`) | M |
| D5 | Reviews | Gate on `views.some(v => v.review)`: hide the pill, `#sec-reviews`, the review columns, the badge and the legend item, and send `#/reviews` to pools. Keep layer 3 as "AI reviewer (not running yet)" and the vault-side check. **Drop "(Claude)" (:1454)** | S |
| D6 | Watcher steps | Links to the Docker and Stellar CLI installs. Stellar Lab as the no-CLI alternative (Generate keypair → Fund with Friendbot; a new key, never your wallet's). `.env`, `up -d`, then **"Check it's running": `docker compose logs -f`**, with what to expect and that "not now" lines are normal. Show the repo link once, not under every copy box (:80) | S |
| D7 | Glossary | Use one word each: **block** (not ledger) and **watcher** (not bot or keeper). Tier 0/1/2 → Public rules / AI alarm / AI reviewer. Remove from the UI: bps, utilization (→ "lent out"), reserve, hatch_zk, AI key, single-party Groth16 (Trust section only). Replace: Reflector → price feed, memory contract → pool log, bad debt, runs, liquidation auction. Explain with `tip()`: XLM, Blend, collateral, share value, zero-knowledge proof, USTRY, raw vs pool price, block | M |
| D8 | Trust & security section + footer | `VITE_REPO_URL` is unset, so every repo link is hidden (:39). Copy: Not audited; Your money (only your wallet withdraws or changes rules; exits pay only you); Proof setup (use the **C6 wording**); Model (use the **C7 wording**); Reviewer; If watchers stop (use the **C5 wording**, not "nothing breaks"); Report a problem → `${REPO_URL}/issues`. **Verify before writing "no upgrade function"** | S + set the Vercel env |

**Cross-check corrections:** the D8 draft said "nothing breaks" when watchers stop, and that the Groth16 worst case is only lost yield. C5 and C6 show both are understated, so use the C wording. "Exit tips capped at 1%" is true per call and, with C2, for a whole exit.

### 15B. Watcher proof

**Urgent bug, B0:** testnet RPC `getEvents` scans at most **10,000 ledgers per request**. `contractEvents` (:1179-1183) stops when it gets fewer than 100 events, so it only ever reads the first 10k-ledger slice after deploy (6,391,170). Past ledger **6,401,170**, new events stop appearing in "What happened", the exit popup, "Recent watcher work" and the chart markers. Fix: keep paging until the cursor ledger (`BigInt(cursor.split("-")[0]) >> 32n`) reaches `latestLedger`. That's about 13 calls (~2.8 s) for 7 days. **S, do first.**

**Facts checked on testnet (7 days):** **0 moved or exited events from any vault.** 2 vaults: CCKC…VGUV (Active in Meadow, 100 XLM) and CBZY…I7JL (Idle, 0 XLM). The memory contract emits **no event** on poke. The only real exits on-chain are 19 `hatch/fired` events from the older hatch_evac contract, which must not be shown as Autopilot. **A real 5 h 21 m watcher outage happened** (22:45–04:07 UTC; GA6S…ZXDZ sent nothing, probably the laptop slept). `restart: always` does not restart *unhealthy* containers.

| # | Point | Hardened design | Effort |
|---|---|---|---|
| B1 | A live example and a feed | Feed: one paged `getEvents` with topic filters `[hatch,moved]` and `[hatch,exited]` and no contract list, **kept only if `contractId` is a factory vault** (anyone can emit these topics). Example card: a real vault named in `deployments.testnet.json` (`autopilot.example_vault`), badged "Example", reading `info` and `value` live. Pin its tx hashes, because events expire after 7 days. Quiet week: "Last watcher transaction: recorded Meadow 12 s ago by GA6S…ZXDZ (tx)", plus the pinned last real move or exit with its date. A real move today: if CCKC's owner adds Blend TestnetV2, the next move check (~5 min) rebalances (quote +231%), labelled as the skewed pool. A real exit: the Storm drill (§11) | M |
| B2 | Proof a bot checked *your* vault | Checks are off-chain and leave no trace, and an on-chain "checked" event would still be only a claim, costing fees per vault per round. **Be honest:** "Watchers check your vault off-chain every ~5 s and send a transaction only when a rule fires. Just now your browser asked your vault itself: no warning sign. Last watcher transaction: N s ago." Drive the check pills from `read(vault,"warning")`, not from `poolData` (:1019). Say that anyone can run a watcher, which is the real defence | S |
| B3 | Watcher address and count | Poke has no event, so read the op source from Horizon `/ledgers/{L}/operations` at each pool's latest and hourly poke ledgers (~24, cached). Keep only direct `memory.poke` ops (vault deposits poke too). Add the `keeper` values from moved and exited events. Show "Watchers seen: at least N (last 6 h)" with last-seen per address. The `keeper` argument is unauthenticated: it shows who got the tip, not who ran the bot | M |
| B4 | AI tier "On-chain" vs running | A proof exists only when the model alarms, so there's no proof heartbeat without changing the circuit. Split into "Model: on-chain" and "Prover: last proven exit", which is **"never on testnet"** today and becomes "N h ago (fire drill)" from `exited` reason 5. The daily Storm cash-drain drill is the only honest liveness signal | S / M (drill) |
| B5 | Checks hidden at 0 XLM | Preview badged "Preview: not watched yet": "If you add XLM now it goes to {bestPool}. That pool right now:" with the same four pills, plus one line on when it would move. **The bot skips Idle vaults** (autopilot.ts:317), so "2 vaults watched" is wrong → "1 vault with money watched · 1 empty" | S |
| B6 | Chart ticks | Snapshot ticks use the same green as "Bot move" and look like axis ticks → drop the per-point ticks. Dot = "Hourly record". One darker neutral tick = "Latest check". Hover: "4.22% a year · hour to ~10:07 UTC · block 6,398,766" (5.0 s per block, measured). Copy: "Each pool is checked about every minute; one record an hour is kept for 5 days." | S |
| B7 | Downtime alerts (no accounts) | A GitHub Action cron every 15 min simulates `memory.latest` (no secret). If the record is older than 120 blocks, it posts to a reserved **ntfy.sh** topic (token in GitHub secrets) and opens or updates an issue "Watcher offline since block N". The site links "Get a phone alert if the watcher stops". The bot calls `process.exit(1)` after ~24 unhealthy rounds so the restart policy works. The real fix is a second watcher on another host | S |
| B8 | 100+ vaults, order, races | Today the vaults run one at a time, and `send` waits up to 60 s, so a bot lands ~1 tx per block and 100 exits take ~8–10 min. Factory order means the oldest vaults get the cash first. A lost race in the same ledger counts as unhealthy and is retried on the fallback RPC. `TRY_AGAIN_LATER`/`DUPLICATE` cause a 60 s stall that blocks everything. **Fixes:** (1) exits and continuing exits first, moves after. (2) Each bot starts at offset `hash(me) mod n`, so bots spread out. **Decision:** this replaces C3's "shuffle"; it's deterministic and spreads bots. (3) Read `info`/`warning` in parallel batches of 10. (4) `TRY_AGAIN_LATER` → next round, and a lost race re-simulates and counts as expected. (5) Site copy: one exit per block per watcher, more watchers is faster, first come first paid when cash is short, tip ≤ 1% (see C2), and the C1 anti-ping-pong wording. Test: a decide.test.ts check of order and offset, then a Storm drill with 2 bots and ~20 vaults | M |

Not verified: whether GA6S…ZXDZ is the Docker container and has tier 1 on; whether CCKC's move passes `destination_safe`; proving time; exit gas under contention; ntfy and cron reliability. The 10k scan cap was measured on soroban-testnet only.

### 15E. Order of work

1. **B0** (the events stop showing soon), **A1** (shows unsigned rules as real), **C2** (exit tips add up), **C4** (withdraw cap + `exit_now`), and the README fixes from C5/C6.
2. Contract hardening: C1 limits + profit check, C6 default `model_pin` + no tip on model exits, C7 the VK TTL, factory storage. These are new contracts, so redeploy, and existing vaults stay on the old code.
3. Make it visibly work: B1, B2, B5, B6, D1, D3, D4. Then the fire drills (§11), which also feed B4 and B8.
4. Clarity and trust: D2, D5–D8, the C wording, A2–A8.
5. Operations: B7 alerts, B3 watcher count, B8 bot ordering, a second watcher host.

## 16. A shorter home page

The home page today (main.ts :701-758) stacks: the hero with an example vault → an on-page nav → How it works (piggy-bank intro, 4 safety layers, "can a bot steal?", comparison table) → Track record (3 stat cards, the replay lanes, What we learned, proof details, Run it yourself) → Pools (table, 3 charts, two notes, Run a watcher) → Reviews. That is too long, and a newcomer leaves before reaching the button.

**Constraint:** earlier the user asked to keep everything on one page rather than many tabs. So keep one page: make the first screen tell the whole story, and fold the rest by default.

**First screen (no scrolling at 1280×800; one short scroll at 375):**
1. The h1 and one sentence: "Put test XLM in your own vault. Watchers keep it in the best-paying pool on your list and pull it back to your wallet if a pool looks unsafe."
2. Three steps on one row: **Pick pools → Set rules → Watchers do the rest.**
3. One proof line from live data: "In a replay of the Feb 2026 YieldBlox attack, the public rules got out 4 blocks before the first borrow." Plus the live "Watcher live · checked Ns ago" pill.
4. One button: **Try the setup (no wallet needed)**. If signed in, **Open your dashboard**.

**Below, everything folded:** one-line rows that open in place (`<details>`, flat dividers, no boxes), each closed by default and opened from its URL (`#/how`, `#/record`, `#/pools`, `#/watchers`):
- **How it keeps you safe:** the 4 layers + "Can a bot steal my XLM?" (2–3 short paragraphs; the comparison table goes inside)
- **The attack replay:** the 3 stat cards; the lanes and proof details open one level deeper
- **Pools, live:** the table; charts open one level deeper
- **Run a watcher:** the steps (see §12)
- **Trust & security:** §15D-D8
- Reviews: hidden until a review exists (§15D-D5)

**Cut:**
- The example-vault card in the hero (the three steps say it faster; a real Example vault goes in "Pools, live", see §15B-B1).
- The on-page nav row (the folded rows are the nav).
- The repeated explanations: the piggy-bank intro and the comparison table both say "your own vault, no company"; keep one.

**Check:** first screen at 1280 and 375 fits as above; every `#/…` link opens and scrolls to its row; Escape closes nothing it shouldn't; no overflow at 375; signed-out and signed-in buttons are right. Effort: M (markup reshuffle; content stays).

## 17. Status (2026-12-23, end of the "complete the plan" pass)

**Done and checked**
- B0 events paging; A1 dashboard draft vs on-chain rules; A2–A6; A7 (Max buttons, wallet Copy + explorer link, footer "Not audited · test money only").
- Contracts: C1 rule bounds + profit check (`TooSmall` = 14), C2 one tip per whole exit and none for AI-alarm exits, C4 withdraw capped at free cash + owner `exit_now`, C6 model pinned by default, factory one-key-per-index storage. 41/41 Rust tests pass.
- Redeployed on testnet: new vault code and factory `CAR3OMJQ…MSFTG`. The old factory `CA6FVO4O…MQ5W` is listed under `old_factories`; the site and watcher read both, so the two existing vaults keep working on the old code.
- Live testnet run on the new code: create → deposit 20 XLM → `exit_now` → all XLM back, vault Idle, model pinned.
- **Found and fixed live:** a deposit, move or exit simulated in the same ledger as the last pool snapshot trapped on-chain (the pool log only read its slots in simulation, then wrote them a ledger later). `sdk/hatch.ts` `prepare` now marks those slots writable, with write room and instruction headroom. Verified on testnet.
- Bot: B8 (exits before moves, a per-watcher start offset, reads in batches of 10, exits the process after 24 failed rounds so Docker restarts it). 12/12 JS tests pass. Watcher rebuilt and running.
- Site: §16 short home page (one screen, then flat folds opened by `#/how`, `#/record`, `#/pools`, `#/watchers`, `#/trust`); D1 rate wording ("Rate a year", "avg of last N h", no "/yr"); D2 replay names and deposits; D3 Yes/Partly/No; D4 amount checks and one-pool wording; D5 reviews hidden until one exists, "(Claude)" dropped; D6 watcher steps; D8 Trust & security; C wording (contagion, replay cash, anti-griefing). Checked at 375px and 1280px on localhost.
- README: C5/C6 corrections, `exit_now`, rule limits, profit check, `.env` steps, the 3 new tests, upgrades and old factories.

**Not done**
- B1 live feed + pinned example vault, B2 pills from `warning`, B3 watcher count, B4 prover liveness, B5 preview at 0 XLM, B6 chart legend beyond the rename, B7 GitHub Action + ntfy alerts (needs the repo), fire drills (§11), second watcher host.
- C7 VK TTL: needs a new `hatch_zk` and re-proposing the model; the current key lasts ~100 days from its proposal.
- D7 glossary is partial (Tier names and "pool log" done; "keeper"/"ledger" remain in places).
- A8 wallet-module list. The dashboard with a real wallet was not clicked through in a browser this pass (contracts were checked from the CLI instead).
- Not deployed to Vercel; no GitHub repo yet.

## 18. Fire drills and the watcher screen (2026-12-23)

**Built**
- **Storm**, a Blend pool (Blend's code) only for drills, with its own price feed (`autopilot.drill` in deployments; not in `pools`, so no one picks it). The watcher records it and keeps its prices fresh.
- `npm run drill -- price|freeze`: a drill vault (key `hatch-drill`) deposits 50 XLM; the script waits until the vault itself reports Storm calm for a minute, then crashes Storm for real, only watches, undoes it, and appends the record to `drills.testnet.json`. The site lists drills under the replay ("Caught N of M"). First price drill: out **2 blocks** after the crash, 49.90 of 50 XLM back.
- **Watcher count** (B3): who sent the pool log's `poke` at each pool's latest and last 6 hourly snapshot ledgers, via Horizon (`h.watchersAt`, `h.pokeLedgers`). Shown on the home page with links and on the watcher screen.
- **Animated watcher screen** (`bot/screen.ts`, one pure function): a hatchling whose eyes scan, radar waves, a cursor stepping over the pools, pool status and last record, watchers seen, vaults, recent exits and moves. In a terminal the watcher draws it live; Docker users run `docker compose exec watcher node bot/view.ts`. Logs stay plain lines.
- **Home page "Run a watcher"** right under the hero: the commands in a terminal box with Copy, the live count, and the same screen drawn from the chain.

**Not done**
- A schedule for drills (GitHub Action, needs the repo); cash-drain (AI proof) and bad-debt drills.
- The watcher image is published on Docker Hub as `harshkkk/hatch-watcher:latest` (public; checked an anonymous pull).

## 19. Three additions (built)

Status: all three are built and on testnet. USDC vaults: `Rules.peg_bps`, `Reason::OffPeg` (8), test `usdc_vault_exits_when_the_dollar_slips`, app coin switch. Partial exit was already in the vault (`Phase::Exiting`). Shield: `contracts/hatch_shield` + `wallet/`, test `shield_lets_anyone_bring_money_home_only_on_a_warning_sign`, `npm run shield-drill`. Finding: the policy runs inside Blend's `submit`, and Soroban forbids re-entering the pool, so the shield is two steps (`arm`, then withdraw while armed). Left: AI alarms for shielded wallets, and smart-wallet setup in the app.

1. **USDC vaults.** Most savings on Stellar are in USDC, not XLM. A vault can hold USDC; for a dollar coin, the warning sign is "it is no longer worth $1" (a small drift, e.g. 0.5%), not a 20% price jump. Each asset gets its own warning levels.
2. **Partial exit.** In an attack the thief borrows the pool's free cash first, so taking everything out at once can fail. The exit takes whatever cash is there now, marks the vault "still exiting", and watchers retry the rest until it is all back in the owner's wallet.
3. **Protect money already in Blend.** No move into a Hatch vault: the user adds a rule to their Stellar smart wallet that allows exactly one action, "withdraw my Blend position back to me", and only when a public warning sign or a proven AI alarm fires. Not checked yet: whether Stellar smart-wallet policies can grant that one action.

**Optional, for the pitch**
- Other apps can ask Hatch's AI checker whether a pool is healthy, backed by a proof.
- A fee only on yield above a base rate; deposits and exits stay free.
