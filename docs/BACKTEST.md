# Backtest: Hatch on the real days

Hatch's real contracts, run against **real mainnet state** from just before an incident, with the **real calls** that followed, replayed in order. Nothing is simulated except Hatch itself and the keeper's "check once per ledger, fire if true".

## YieldBlox (Blend V2 pool, Feb 22 2026, ~$10.97M)

```
cargo test -p hatch_tests yieldblox_replay -- --nocapture
```

### Result
| Ledger | What happened on mainnet | Hatch in the replay |
|---|---|---|
| 61,340,287 | (checkpoint; snapshot) | Bob arms an order with the app's default alarms; all 9 quiet |
| **61,340,315** | Reflector rounds price USTRY ~100× | **Fires.** Bob receives **1,280,238.73 XLM, 100% of his deposit** |
| 61,340,367 | Reflector repeats the price; the pool's oracle adapter accepts it | |
| **61,340,371** | **Attacker's first borrow: 14,000 USDC** | Bob left **56 ledgers (~5.5 min) earlier** |
| 61,340,384 | Borrow: 1,000,196 USDC | |
| 61,340,408 | Borrow: 61,249,278 XLM | |
| 01:52–03:10 UTC | Bad debt written off (reported) | XLM depositors who stayed lost 52.48% |

- **Bob is a real depositor:** the pool's largest XLM depositor with no debt at the snapshot (`GDIDAYNCTXAB2WD7V33B4JQMG7FU4IN4OBJKDLCNTLUIJLWN6AVJX7VL`), picked by the test from the snapshot itself.
- **Every attacker call replays successfully** after Bob leaves, so the attack itself is reproduced.
- **What fired:** `OracleJump` on USTRY, read on the Reflector DEX feed `CALI2BYU…LE6M`, which the pool's adapter lists in its `oracles()`.

### What the replay taught us (and what we changed)
- **The pool's own oracle can't show a jump.** This pool prices through an adapter (`CD74A3C5…`) that has `lastprice` but no `prices(asset, n)`. A third depositor ("Carol") armed `OracleJump` on the adapter itself, and **it never fired**. Hatch's fault-tolerant alarms turned that into a quiet `false` instead of a revert.
- **Fix, in the plugin:** the Blend plugin now reads the adapter's `oracles()` and watches the raw feeds behind it ([sdk/plugins.ts](../sdk/plugins.ts)). The replay builds Bob's alarms the same way, so the result above is what the app would arm today.

### What it does not show
- **Alice's loss happened later.** Right after the last borrow, XLM utilization in the replay is 60.8%, and Alice (the second-largest depositor, unprotected) could still withdraw. Depositors lost money when the bad debt was written off 1.5–3 hours later, outside this replay window. So the claim is: **Hatch had Bob out before the first borrow**, not "Alice was stuck at that minute".
- **A faster attacker** could put the price update and the borrow closer together. This shows the window of *this* attack.
- **If many depositors evacuate,** the attacker borrows less. Good, but it makes "money saved" impossible to compute exactly.

### How the replay is built
| Input | Source | File |
|---|---|---|
| Contract state at ledger 61,340,287 | Stellar's public history archive via `stellar snapshot create` | `backtest/snapshot.sh` → `yieldblox-61340287.json` (57 MB, not committed) |
| Every call to the pool and the 3 Reflector feeds, ledgers 61,340,288–61,340,410 | SDF's mainnet Horizon (exact XDR arguments) | `backtest/fetch-calls.mjs` → `yieldblox-calls.json` (14 calls) |
| Contract code | Blend pool and backstop: `contracts/tests/wasm/` (hashes `a41fc53d…`, `c1f4502a…`); Reflector `df88820e…` and adapter `8cf43882…` from a mainnet RPC | `backtest/wasm/`, each checked against its sha256 |
| Accounts and trustlines of the callers, Bob, Alice and Carol | A mainnet RPC, **today's** state | `backtest/fetch-accounts.mjs` → `yieldblox-accounts.json` |

**Adjustments, all in the test with a comment:**
- **Protocol version:** the archive state is protocol 25 and the test host runs protocol 30, so the version number is raised. The contracts and their state are unchanged.
- **Accounts:** `stellar snapshot create` 30.1.0 wrote only contract data, so accounts and trustlines come from today's state. The borrowers only *receive* tokens, so these entries just have to exist.
- **Attacker's USTRY:** its balance at the time isn't in the data (the trustline is empty today), so the test credits exactly what the attacker's two USTRY deposits in the window move.
- **One call is not replayed:** another user's deposit at 61,340,334, of a token missing from the snapshot, reverts in the replay. It doesn't touch the borrowed reserves.

To rebuild from scratch:
```
sh backtest/snapshot.sh --address CD74A3C54EKUVEGUC6WNTUPOTHB624WFKXN3IYTFJGX3EHXDXHCYMXXR --address CAQQR5SWBXKIGZKPBZDH3KM5GQ5GUTPKB7JAFCINLZBC5WXPJKRG3IM7   # ~4.3 GB download once
node backtest/fetch-calls.mjs 61340288 61340410 backtest/yieldblox-calls.json CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M CBKGPWGKSKZF52CFHMTRR23TBWTPMRDIYZ4O2P5VS65BMHYH4DXMCJZC
node backtest/fetch-accounts.mjs https://mainnet.sorobanrpc.com GCRYUGD5NVARGXT56XEZI5CIFCQETYHAPQQTHO2O3IQZTHDH4LATMYWC GDIDAYNCTXAB2WD7V33B4JQMG7FU4IN4OBJKDLCNTLUIJLWN6AVJX7VL GACCBSKZSBXIJTQQ3XI6AJVWBMRJFHS2VRSN3YLUVGCR5UTTS74DMXUX GAGCFJNK7ETAKASG3WPPYEDHAKGUWA5NJSW7RHPX3RIJPZSPIN2XGLI3
```

## Autopilot on YieldBlox (same snapshot, same calls)

```
cargo test --release yieldblox_autopilot -- --nocapture
```
Skipped unless the private proving key is at `zk/secret/pk.bin`. Writes [backtest/yieldblox-autopilot.json](../backtest/yieldblox-autopilot.json).

Two more real depositors move their deposit into Autopilot vaults at the snapshot. A watcher pokes the memory contract every ledger, scores the live inputs with the private model, and proves only when it alarms.

| Who | Rules | Out at | vs first borrow | Got back |
|---|---|---|---|---|
| Dana (`CBDOIGFO…`, the next depositor whose account is in the snapshot) | public rules: 50% price jump, no AI | 61,340,367 (the pool's adapter accepts the fake price) | 4 ledgers early | 45.17 of 45.17 XLM |
| Carol (`GAGCFJNK…`) | AI model only (`price_jump_bps` = max, so public price rules never fire) | 61,340,408 (the 61M XLM borrow) | 37 ledgers late | 50,007.43 of 50,007.43 XLM |

Carol's exit carries a real Groth16 proof, checked on-chain: 83,139,917 instructions for the whole exit.

**Why the model fired late.** It scores the fake-price ledger 58,022; the alarm bar is 59,957. The first version also missed (14,941 vs 15,357). After that miss, and before this run, we changed how training prices are read (median of the last 3 trades) and picked the forest size by held-out synthetic recall. YieldBlox was never used for training or for choosing settings.

## The AI model's training and test data

| Step | Source | File |
|---|---|---|
| ~7 days of Blend V2 mainnet events: 24,042 events, ledgers 66,015,999–66,136,916, plus current reserve state and Horizon 5-minute candles | Mainnet RPC (following its cursor) and Horizon | `backtest/fetch-blend-history.ts` → [blend-history.json](../backtest/blend-history.json) |
| Reserve state rebuilt backwards from the events, one snapshot per ledger, for the 2 busiest pools (`CBAKAZUE…`, `CAJJZSGM…`; YieldBlox's `CCCCIQSD…` left out) | the file above | `zk/src/dataset.rs` |
| ~60k normal samples over gaps of 1–720 ledgers; ~30k attack samples made by injecting fake prices (1.6×–300×), cash drains, bad debt and runs into copies | the snapshots | `zk/src/dataset.rs` |
| A random forest, 64 trees of depth 4, 5 features tried per split; the alarm bar is the highest normal training score + 1 | 80% of samples | `zk/src/train.rs` |
| Held-out test: **0 false alarms in 11,995** normal samples, **5,593 of 6,003 simulated attacks caught (93%)** | the other 20% | [model-report.json](../backtest/model-report.json) |

The model's weights and the seed stay private (`zk/secret/`, not committed); only the verifying key is public ([zk/models/](../zk/models)).

## Not done yet ⏳
- **Comet (Aug 2026) replay** for `AmmLoss`: same method, not built. The `AmmLoss` alarm is covered by tests on the real Comet Wasm (`amm_loss_fires_on_drain`, `amm_normal_swaps_never_fire`).
- **False-alarm history for v1's fixed alarms** over every ledger since Blend V2 launched: not built. It needs months of contract events, and RPC keeps only 7 days. (The AI model's false-alarm test above uses the 7 days RPC keeps.)
