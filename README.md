# Hatch Autopilot

**Your savings, always in the best safe pool.**
Sign once. Autopilot keeps your XLM or USDC in the best-paying Blend lending pool on *your* list, and pulls it out when a pool shows attack signs. Watcher bots do the work, but your own vault contract checks every rule on-chain before any money moves, and AI alarms must carry a zero-knowledge proof. Already in Blend? A **Hatch shield** guards a smart wallet's position where it is.

> **Live on Stellar testnet.** Contracts, watcher bot and web app work end to end. Every claim below links to a test, a data file or a testnet contract.
>
> **App:** [hatch-plum.vercel.app](https://hatch-plum.vercel.app) · **Factory:** [`CCKQWMPT…EHGF`](https://stellar.expert/explorer/testnet/contract/CCKQWMPTHE4ATHGLLHQTOXK342AJE4JRI5H3C6SPUASSEL74MPSTEHGF) · **Shield:** [`CC4UXISA…YSMJM`](https://stellar.expert/explorer/testnet/contract/CC4UXISAZA4NJHWJYDVUA4EGZWSWCHH4OPSD32YNJNJ4LH5QAZRYSMJM) · **Watcher image:** [`harshkkk/hatch-watcher`](https://hub.docker.com/r/harshkkk/hatch-watcher)

<img src="docs/images/app-home.png" alt="Hatch home page: 'Your savings, always in the best safe pool', three steps, the YieldBlox replay result, and a live watcher screen drawn from the chain." width="100%">

## In short
- **Problem.** Lending rates on Stellar move between pools every day, and pools get attacked (YieldBlox, Feb 2026, ~$10.97M). Moving money yourself means watching all day; a yield vault means a shared pot and its managers.
- **Your own vault, your own rules:** which pools, how much better a pool must pay before moving, how often, and what gets you out. Money only ever goes to a pool on your list or back to your wallet.
- **Anyone can run a watcher.** A bot can only *ask* your vault to move or exit; the vault re-checks the rule on-chain and reverts if it doesn't hold.
- **Four tiers of checks:**

  | Tier | Who | Can it move money? |
  |---|---|---|
  | 0 · Public rules | Anyone; the vault checks | Exits on a frozen pool, a price jump, a share-value drop, a code change, or (USDC) a price 2% off $1 |
  | 1 · Proven AI model | A watcher with the private model | Exits only, with a Groth16 proof that the published model alarmed on recorded history |
  | 2 · AI review | One reviewer key, verdicts signed on-chain | **No.** It can only stop moves *into* a pool |
  | 3 · You | Your wallet | Withdraw everything, any time, in one signature |

**Proof it works**
- **YieldBlox replay** (real mainnet state, real Blend Wasm, block by block): public rules got a depositor out **4 ledgers before the attacker's first borrow**; the AI model alone fired 37 ledgers late and still got **100%** back.
- **AI model on held-out data:** **0 false alarms in 11,995** real Blend mainnet moments; **93%** (5,593 of 6,003) of held-out **simulated** attacks caught ([model-report.json](backtest/model-report.json)).
- **Proof check on-chain:** 45M of the 400M instructions a transaction may use (83M on YieldBlox's real state).
- **Live fire drills:** staged crashes on a drill-only testnet pool, caught by running watchers in 1 to 4 blocks for vaults, and in 6 blocks (~30 s) for a shielded smart wallet, 50 of 50 XLM back. A copy of the YieldBlox attack, with the public price limit set out of reach, was caught by **the AI alarm alone, with its proof checked on-chain**, in 8 blocks ([drills.testnet.json](drills.testnet.json)).
- **44 Rust tests** against the real Blend V2 Wasm, and **29 JS tests** for the watchers and the terminal app.

## How it works

<img src="docs/images/architecture.excalidraw.svg" alt="Your wallet signs once in the web app. The factory creates your vault, which supplies to Blend pools and moves to the best rate. Watchers record pools in the pool log and send exit or move requests; the vault reads warning signs from the pool log, verifies AI alarms with the Groth16 proof checker, and exits pay only your wallet." width="100%">

<img src="docs/images/vault-life.excalidraw.svg" alt="A vault goes Idle, deposit, Active, moves only to pools on your list, exits on a warning sign or AI alarm to Exiting, and everything goes back to you." width="100%">

| Contract | What it does |
|---|---|
| `hatch_factory` | Deploys one vault per (owner, coin) and lists them for watchers. |
| `hatch_vault` | Your rules and your pool position: `deposit`, `withdraw`, `rebalance`, `exit`, `exit_now`, `quote`, `warning`. A move pays the watcher 0.1 of your coin; a whole exit at most one tip, none for an AI-alarm exit. |
| `hatch_memory` | Contracts can't read the past, so anyone may store a pool snapshot here (once per ledger). Vaults only trust stored numbers. |
| `hatch_zk` | Checks Groth16 proofs on Stellar's BN254 host functions. The verifying key *is* the model commitment; a new model waits out a public delay, and a vault uses it only after its owner signs. |
| `hatch_review` | The AI reviewer's signed verdict per pool, with a sha256 of the facts it read. |
| `hatch_shield` | An OpenZeppelin smart-account policy: guards money a smart wallet already has in a Blend pool (below). |

**Before a move** the vault checks: the pool is on your list; it really paid your minimum gain more over your hold time (from stored snapshots, so a momentary spike can't pull you in); cooldown and weekly limit; no warning sign or "stop moves in" review on the target; the move earns back twice its tip within 30 days; and what lands is what left.
**Before an exit** a reason must hold right now; without one, `exit` reverts. If the pool lacks cash, the exit takes what it can and stays open so any watcher finishes it later.

### USDC vaults
One vault per coin. A USDC vault has one more public rule: it exits when the pool's oracle prices USDC **2% or more away from $1**. A low USDC price lets borrowers take more USDC against the same collateral, which is the USDC savers' loss. On testnet, Harbor and Meadow lend Hatch's test USDC at different rates, and anyone can get some from a standing offer on Stellar's exchange (the app does it in one signed trade).

### The Hatch shield: money already in Blend
Moving into a vault is a step many people won't take. With an [OpenZeppelin smart wallet](https://docs.openzeppelin.com/stellar-contracts/accounts/smart-account) (`stellar-accounts` 0.8), the owner adds one rule instead: **no signer, scoped to one pool, with `hatch_shield` as its policy.** Then:
1. A watcher sees a warning sign on that pool and calls `shield.arm(wallet, rule)`, which checks the pool on-chain and arms the guard for ~5 minutes.
2. The watcher calls `pool.submit(wallet → wallet, withdraw)`. The pool asks the wallet; the wallet runs the policy, which allows **only withdrawals of the guarded coin, paid to the wallet itself, while armed.**

Two steps because the wallet's check runs inside the pool's own `submit`, and Soroban doesn't let the policy call back into that pool. The rule can't borrow, touch other coins or pay anyone, so the worst a watcher can do is bring the owner's money home. A minimal wallet is in [wallet/](wallet) (its own workspace: the OpenZeppelin crate needs soroban-sdk 28).

## Track record: YieldBlox, replayed

<img src="docs/images/exit-flow.excalidraw.svg" alt="A price jumps 100x, the pool log records it, a watcher sees vault.warning() and calls exit, the vault re-checks the rule and pays the owner. In parallel the AI model alarms, a Groth16 proof is made and verified before exiting." width="100%">

On Feb 22, 2026 an attacker pushed a fake USTRY price into a Blend pool and borrowed ~$10.97M against it. We loaded the pool's mainnet state at the ledger before and replayed every real call with the real Blend Wasm ([BACKTEST.md](docs/BACKTEST.md)).

| Who | Protection | vs first borrow | Got back |
|---|---|---|---|
| Dana (real depositor) | Autopilot, public rules | **4 ledgers early** | 100% |
| Carol (real depositor) | Autopilot, AI model only | 37 ledgers late | 100% (cash was left) |
| Alice | none | — | lost 52.48% to bad debt |

**The honest part:** the model was trained without YieldBlox and still misses the fake price itself (97% of its alarm bar), firing on the drain instead. We report that rather than tune on the test case; that's why the public rules come first.

**Fire drills.** Storm is a testnet pool only for drills, with its own price feed. `npm run drill -- price|freeze|ai` (a vault; `ai` copies the YieldBlox attack and leaves only the AI alarm to catch it) and `npm run shield-drill` (a shielded smart wallet) crash Storm for real, then only watch: a running watcher must notice and get the money out, and the contract checks the reason. Results go to [drills.testnet.json](drills.testnet.json) and the site.

## Key decisions
1. **One vault per user, not a shared pool.** No pooled accounting to exploit, no manager, and one user's rules can't touch another's money.
2. **Watchers are untrusted; the contract is the judge.** The worst a bad bot can do is waste its own fees.
3. **History as a contract.** `hatch_memory` stores snapshots every ledger, so nobody can block a fresh one before an attack, and a later poke can't make a valid proof go stale.
4. **Groth16 over BN254 with arkworks.** A fixed random forest (64 trees, depth 4) compiled into the circuit: a proof can only say "this exact model alarmed on these exact inputs".
5. **The model stays private; its verifying key is public.** Public weights would let an attacker score just under the bar. A forged proof could only exit *to the owner* and earns no tip.
6. **The AI reviewer can only say no.** It can block moves into a pool, never move money.
7. **Our own Blend world on testnet**, from Blend's exact Wasm (same code hashes as mainnet): Harbor and Meadow, plus Blend's own pool. The test XLM price follows the real XLM/USDC close on Stellar's mainnet exchange, at most 5% an hour.

## Try it
1. Open [hatch-plum.vercel.app](https://hatch-plum.vercel.app), switch your wallet to **Testnet** and get test XLM from [Stellar Lab's faucet](https://lab.stellar.org/account/fund?$=network$id=testnet).
2. **Set up:** pick XLM or USDC, your pools and rules (defaults are sensible), and sign twice.
3. **Run a watcher:** the **Watchers** tab builds a `compose.yml` for the public image; your key stays in `.env` or your shell.

**Prefer a terminal?** `npm run tui` shows live pools, watchers and the track record. Add `-- G...` to see that wallet's vault, or `-- --key my-key` (a Stellar CLI key) to deposit and withdraw too. New vaults are set up in the web app.

## Run everything
Needs Rust (GNU toolchain on Windows), the Stellar CLI and Node 22+.
```
stellar contract build && (cd wallet && stellar contract build)
cargo test -p hatch_tests --release
npm install && npm run test:js
npm run app                      # http://localhost:5180
HATCH_BOT_KEY=my-watcher npm run autopilot
npm run deploy:autopilot         # your own copy on testnet (resumable)
```
Watcher settings: `HATCH_BOT_KEY`/`HATCH_BOT_SECRET` (its account), `HATCH_MODEL_DIR` (tier 1, private model files; older models go in subfolders, for vaults whose owners haven't switched), `HATCH_REVIEWER_KEY` + an AI key (tier 2: `ANTHROPIC_API_KEY`, or `ant auth login` and `HATCH_REVIEW=1`; for another Anthropic-compatible API, also `ANTHROPIC_BASE_URL` and `HATCH_REVIEW_MODEL`), `HATCH_ORACLE_KEY` (testnet price-feed upkeep), `HATCH_RPC`. Secrets come from the shell or a secret store, never from files in the repo.

## Testnet deployment
| Contract | Address |
|---|---|
| Factory | [`CCKQWMPTHE4ATHGLLHQTOXK342AJE4JRI5H3C6SPUASSEL74MPSTEHGF`](https://stellar.expert/explorer/testnet/contract/CCKQWMPTHE4ATHGLLHQTOXK342AJE4JRI5H3C6SPUASSEL74MPSTEHGF) |
| Earlier factories (vaults keep their code) | [`CAR3OMJQ…MSFTG`](https://stellar.expert/explorer/testnet/contract/CAR3OMJQYVL63TBZP5NEJCTFYUYZIV5GVED7VIJSE3TSZIRAOK5MSFTG), [`CA6FVO4O…MQ5W`](https://stellar.expert/explorer/testnet/contract/CA6FVO4OCN7YHXTAMF6BZNLDWTO54DED3OB5D5FWRLMLFOSSN3SSMQ5W) |
| Shield | [`CC4UXISAZA4NJHWJYDVUA4EGZWSWCHH4OPSD32YNJNJ4LH5QAZRYSMJM`](https://stellar.expert/explorer/testnet/contract/CC4UXISAZA4NJHWJYDVUA4EGZWSWCHH4OPSD32YNJNJ4LH5QAZRYSMJM) |
| Memory | [`CCU5V5ZNW23334OOUZCPMGLYMPSQXCMTGA2QWHNNSVTNWMJU2TATH32B`](https://stellar.expert/explorer/testnet/contract/CCU5V5ZNW23334OOUZCPMGLYMPSQXCMTGA2QWHNNSVTNWMJU2TATH32B) |
| Proof checker | [`CAX6JBSLP2UXWIRLVBHXZVV772V7UN623VBVACCOMA26KWDOHQK3MWPY`](https://stellar.expert/explorer/testnet/contract/CAX6JBSLP2UXWIRLVBHXZVV772V7UN623VBVACCOMA26KWDOHQK3MWPY) |
| Review | [`CAD4NS64O5YOU7V2HKSDYUBAWMGWZFLZQCOPOOFRFYH27DK2WKP6H6LK`](https://stellar.expert/explorer/testnet/contract/CAD4NS64O5YOU7V2HKSDYUBAWMGWZFLZQCOPOOFRFYH27DK2WKP6H6LK) |
| Harbor / Meadow pools (Blend V2) | [`CBCSZFHU…CGZHD`](https://stellar.expert/explorer/testnet/contract/CBCSZFHUDA66JNQYO62I2RG7CD4GHHZYKGH5VETUI4LHA6GMGU3CGZHD) / [`CAL3D3P7…FRZCJ`](https://stellar.expert/explorer/testnet/contract/CAL3D3P7DMKUGVHIVRFPWXMF73YZB5P2X4Z4GDY2QYZE2H7JDNNFRZCJ) |
| Blend's own testnet pool | [`CCEBVDYM…Q44HGF`](https://stellar.expert/explorer/testnet/contract/CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF) |
| Storm pool (drills only) | [`CADFUM7A…5GW5YOS`](https://stellar.expert/explorer/testnet/contract/CADFUM7ABTH6A26PAZOVINND5WQ7EVMLL6YI3AVMPVIEQWSXR5GW5YOS) |

Model `4c20a4432af14f8bb93a93fcac2f756fc3e43a4fb28a7cf6e8749168357ed231`, verifying key in [zk/models/](zk/models).

## Verify it yourself
`stellar contract build`, `(cd wallet && stellar contract build)`, then `cargo test -p hatch_tests --release <name>`:

| Claim | Test |
|---|---|
| Moves happen only when every rule holds | `moves_only_when_the_rules_hold` |
| A price jump exits and pays only the owner | `exits_on_a_price_jump_and_pays_only_the_owner` |
| A proven model alarm exits; forged proofs are rejected | `exits_on_a_proven_model_alarm_and_rejects_fakes` |
| A USDC vault exits when the pool prices USDC off $1 | `usdc_vault_exits_when_the_dollar_slips` |
| The shield lets anyone bring money home, only on a warning sign, with real wallet auth | `shield_lets_anyone_bring_money_home_only_on_a_warning_sign` |
| A pool short of cash gives a partial exit that finishes later | `partial_exit_when_cash_runs_out_then_finishes` |
| The review can't move money; only the owner can withdraw | `review_can_block_moves_in_but_not_move_money`, `only_the_owner_controls_money` |
| The YieldBlox replay (needs the snapshot and the proving key) | `yieldblox -- --nocapture` |

## Limitations
- The AI model misses YieldBlox's fake price by 3% of its bar; keep the public rules on (the app always does).
- Testnet pools are tiny, so ordinary deposits can look like a run to a mainnet-trained model.
- A false alarm is a real exit: the money lands in your wallet and you lose yield until you go back in.
- An attack that lands in one transaction can't be front-run by any watcher.
- The trusted setup is single-party, and the contracts are not audited. Testnet only.
- Shield setup is from code today (the rule above); the web app doesn't create smart wallets yet.

Hatch v1 (standing evacuation orders) is also in this repo: [V1.md](docs/V1.md). Contracts have no upgrade function: a new vault build gets a new factory, and the site and watchers read every factory in `deployments.testnet.json`.
