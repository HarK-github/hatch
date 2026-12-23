# Hatch Autopilot

**Your savings, always in the best safe pool.**
Sign once. Autopilot keeps your XLM in the best-paying Blend lending pool on *your* list, and pulls it out when a pool shows attack signs. Watcher bots do the work, but your own vault contract checks every rule on-chain before any money moves, and AI alarms must carry a zero-knowledge proof.

> **Status: live on Stellar testnet.** Contracts, watcher bot and web app work end to end. Every claim below links to a test, a data file or a testnet contract. Anything marked ⏳ is not done and not claimed.
>
> **App:** [hatch-plum.vercel.app](https://hatch-plum.vercel.app) · **Testnet factory:** [`CAR3OMJQ…MSFTG`](https://stellar.expert/explorer/testnet/contract/CAR3OMJQYVL63TBZP5NEJCTFYUYZIV5GVED7VIJSE3TSZIRAOK5MSFTG) · **Watcher image:** [`harshkkk/hatch-watcher`](https://hub.docker.com/r/harshkkk/hatch-watcher)

<img src="docs/images/app-home.png" alt="Hatch home page: 'Your savings, always in the best safe pool', three steps, the YieldBlox replay result, and a live watcher screen drawn from the chain." width="100%">

---

## TL;DR for judges
- **Problem.** Lending rates on Stellar move between pools every day, and pools get attacked (YieldBlox, Feb 2026, ~$10.97M). Moving money yourself means watching all day. A yield vault means handing your money to a shared pot and its managers.
- **What Autopilot does.**
  - You get **your own vault contract** with **your own rules**: which pools are allowed, how much better a pool must pay before moving, how often moves may happen, and what gets you out.
  - **Anyone** can run a watcher bot. A bot can only *ask* your vault to move or exit. The vault re-checks the rule on-chain and reverts if it doesn't hold.
  - Money only ever goes **to a pool on your list, or back to your wallet**. Exits pay only you.
- **Four layers of checks**, each weaker in power than the one before it:
  | Tier | Who | Can it move money? |
  |---|---|---|
  | 0 · Public rules | Anyone; the vault checks | Yes: exits on a frozen pool, a price jump, a share-value drop, or a code change |
  | 1 · Proven AI model | A watcher with the private model; the vault checks the proof | Yes: exits only, and only with a zero-knowledge proof that the published model alarmed on the pool's recorded history |
  | 2 · AI review (Claude) | One reviewer key; verdicts are signed on-chain | **No.** It can only stop moves *into* a pool, or warn users |
  | 3 · You | Your wallet | Withdraw everything at any time, in one signature |
- **Proof it works:**
  - **Replayed on the real YieldBlox attack** (real mainnet state, real calls, real Blend code): the public rules got a depositor out **4 ledgers before the attacker's first borrow**. With rules off, the AI model alone fired **37 ledgers late**, and that depositor still got **100% back**. Both results are below, with what went wrong.
  - **AI model on held-out data:** **0 false alarms in 11,995** moments of real Blend mainnet history, and **5,593 of 6,003 (93%)** held-out test attacks caught ([backtest/model-report.json](backtest/model-report.json)).
  - **On-chain proof check:** a model-alarm exit, proof included, costs 45M of the 400M instructions a Stellar transaction may use (83M on YieldBlox's real mainnet state).
  - **41 Rust tests** against the real Blend V2 Wasm: forged proofs and wrong inputs are rejected, moves outside your list revert, the review can't move money, and only the owner can withdraw.
  - **Live on testnet:** a vault was created, funded, withdrawn and refunded through the web app ([vault](https://stellar.expert/explorer/testnet/contract/CCKCSS4LVXOGCNGLESKHEM4WSGSKIAZWP6NLW2JFGZ666QOQ5BAQVGUV)), and the watcher bot pokes pools on its own.

## How it works

<img src="docs/images/architecture.excalidraw.svg" alt="Your wallet signs once in the web app. The factory creates your vault, which supplies XLM to Blend pools (Harbor, Meadow, Blend TestnetV2) and moves to the best rate. Watchers record pools in the pool log and send exit or move requests to the vault; the vault reads warning signs from the pool log, verifies AI alarms with the Groth16 proof checker, and exits pay only your wallet." width="100%">

<img src="docs/images/vault-life.excalidraw.svg" alt="A vault goes Idle (XLM in your wallet), deposit, Active (earning in a pool), moves to a better pool only from your list, exits on a warning sign or AI alarm to Exiting, and every XLM goes back to you. The rules you sign once are listed beside it." width="100%">

```
 you (once)                  watcher bots (anyone)              Stellar
 ──────────                  ─────────────────────              ───────
 pick pools + rules
 sign: factory.create ─────────────────────────────────────▶ your vault contract (your rules)
 sign: vault.deposit  ─────────────────────────────────────▶ vault → Blend pool.submit(supply)

                             every ledger or so:
                             memory.poke(pool)  ───────────▶ memory: stores pool snapshots
                             reads vault.quote / warning
                             runs the private model
                               better pool?  ── rebalance ─▶ vault re-checks: on your list? paid ≥ min gain
                                                              over your hold time? cooldown? weekly limit?
                                                              review says OK? → withdraw A, supply B
                               warning sign? ── exit ──────▶ vault re-checks the public rule → money to you
                               model alarm?  ── exit+proof ▶ vault checks inputs = memory's numbers,
                                                              zk contract checks the proof → money to you
```

**The contracts** (all in [contracts/](contracts)):
| Contract | What it does |
|---|---|
| `hatch_factory` | Deploys one vault per (owner, token). Lists vaults for watchers. |
| `hatch_vault` | Holds your rules and your pool position. `rebalance`, `exit`, `exit_now`, `deposit`, `withdraw`, `quote`, `warning`, `info`. Pays the watcher a small tip (0.1 XLM by default) for a move, and at most one tip for a whole exit (none for an AI-alarm exit). |
| `hatch_memory` | Contracts can't read the past, so anyone may ask this contract to store a pool's state (once per ledger). Vaults compare stored snapshots: "has pool B really paid more than A over the last 2 hours?" and "what are the model's 8 inputs between these two snapshots?" |
| `hatch_zk` | Checks Groth16 proofs on Stellar's BN254 curve functions. Holds the model's verifying key. A new model must wait a public delay (60 ledgers on testnet) before it counts. |
| `hatch_review` | Stores the AI reviewer's signed verdict per pool, with a fingerprint of the facts it read. |

**What a vault checks before a move:** the target is on your list and different from the current pool; the target's share value really grew faster than the current pool's by at least your minimum gain, measured from stored snapshots over your hold time (so a pool that spikes for a moment can't pull you in); your cooldown has passed and your weekly move limit isn't used up; the target shows no public warning sign and its latest review is below "Stop moves in"; the move should earn back twice its tip within 30 days at your vault's size (else `TooSmall`); and the amount that lands in the new pool is what left the old one. Rules are bounded when set: tip at most 1 XLM, cooldown at least 60 blocks, at most 7 moves a week.

**What a vault checks before an exit:** a reason must hold right now: the pool is frozen or on ice (your `exit_status`), a price in the pool jumped more than your limit since the last stored snapshot, a share's value went down, the pool's code hash changed, or a valid model-alarm proof. Without a reason, `exit` reverts with `NoReason`. If the pool lacks cash, the exit takes what it can and any watcher can finish it later. A whole exit pays the watcher at most one tip (shared across the steps, and never more than 1% of a step), and an AI-alarm exit pays none, so a forged alarm earns nothing. The owner can start a full exit any time with `exit_now`; a plain `withdraw` takes at most the pool's free cash.

## Track record: the YieldBlox attack, replayed

<img src="docs/images/exit-flow.excalidraw.svg" alt="A price jumps 100x, the pool log records it, a watcher sees vault.warning() is true and calls exit, the vault re-checks the rule on-chain and sends XLM back to the owner. In parallel the AI model alarms on recorded pool history, a Groth16 proof is made and the vault verifies it before exiting. Live drills: fake price caught 2 blocks after the crash, pool freeze in 4." width="100%">

On Feb 22, 2026 an attacker pushed a fake price for USTRY into a Blend pool on mainnet and borrowed about $10.97M against it. We loaded the pool's mainnet state from Stellar's history archive at the ledger before, replayed every real call block by block with the real Blend Wasm, and ran Autopilot against it. Full method: [BACKTEST.md](docs/BACKTEST.md).

| Who | Protection | Out at ledger | vs first borrow (61,340,371) | Got back |
|---|---|---|---|---|
| Dana (a real depositor) | Autopilot, public rules | 61,340,367 (fake price accepted) | **4 ledgers early** | 100% |
| Carol (a real depositor) | Autopilot, AI model only (public rules off) | 61,340,408 (the 61M XLM borrow) | 37 ledgers late | 50,007.43 XLM, 100% (cash was left) |
| Bob (the largest XLM depositor) | Hatch v1 order on the raw price feed | 61,340,315 | 56 ledgers early | 100% |
| Alice | none | — | — | lost 52.48% when the bad debt was written off (reported) |

**The honest part.** The AI model was trained without YieldBlox. Its first version scored the fake-price ledger 14,941 against an alarm bar of 15,357: a miss. **After seeing that miss** we changed two things: training prices became the median of the last 3 trades (closer to how a price oracle reads), and the forest size was chosen by recall on held-out *synthetic* attacks, never on YieldBlox. The final model still scores that ledger 58,022 against a bar of 59,957 (97%), so it still misses the fake price itself and fires on the drain 41 ledgers later. We report that rather than tune further on the test case. That's why Autopilot stacks checks: the public rules catch a fake price at once, and the model watches for what rules don't spell out (drained cash, runs, bad debt).

### Fire drills: real crashes on testnet

The replay shows the rules work on a real attack; drills show the *live* watchers catch one. Storm is a Blend pool Hatch runs on testnet only for drills, with its own price feed, so nothing on it can reach Harbor, Meadow or anyone's vault. `npm run drill -- price` (or `freeze`) puts 50 test XLM in a drill vault on Storm (public rules only), waits until the vault itself reports Storm calm, then crashes Storm for real: XLM at 100× on Storm's feed, or the pool frozen by its admin. The script does nothing else: a running watcher has to notice, send the exit, and the vault checks the reason on-chain. The script then undoes the crash and appends the attack and exit transactions to [drills.testnet.json](drills.testnet.json), which the site lists under the replay. First run: the fake price was caught **2 blocks (~10 s) later**, 49.90 of 50 XLM back (0.1 XLM watcher fee). Drills are never a button on the site.

**Carol's proof** is in [backtest/yieldblox-autopilot.json](backtest/yieldblox-autopilot.json): the model hash, the 8 inputs, the Groth16 proof and its on-chain cost (83,139,917 instructions).

## Key decisions

1. **One vault per user, not a shared pool.** Your rules, your position, your exit. No pooled accounting to exploit, no manager who can change strategy for everyone, and an attack on one user's rules can't touch another's money. The cost: each user pays to deploy a contract once.
2. **Watchers are untrusted; the vault is the judge.** Any bot can submit any move or exit. Every condition is re-checked inside the vault, so the worst a bad bot can do is waste its own fees. Several watchers at once are safe.
3. **Memory as a contract.** A vault can't read history, and a watcher could lie about it. `hatch_memory` lets anyone store a snapshot once per ledger, and vaults only trust stored numbers. Three details came from attacking our own design:
   - **Pokes are allowed every ledger.** An earlier design allowed one every 6 ledgers, so an attacker could poke just before an attack and block a fresh snapshot for 6 ledgers.
   - **A proof may use any two stored snapshots** (the newer at most 120 ledgers old, at most 720 apart), so a later poke can't make a valid alarm proof go stale.
   - **A missing oracle price carries the last known price forward** instead of storing 0, which would have hidden a jump.
4. **Groth16 over BN254, written with arkworks, instead of a zkML framework or Noir.** Soroban has BN254 pairing host functions (SDK 30.1), so a Groth16 check costs ~29M instructions on-chain. The model is a fixed random forest (64 trees, depth 4) compiled into the circuit, so **the verifying key *is* the model commitment**: a proof can only say "this exact model alarmed on these exact inputs".
5. **The model stays private; only its verifying key is public.** If the weights were public, an attacker could tune an attack to score just under the bar. Users judge it by its track record, and the proof stops us from alarming with any other model. A new model has to wait out a public delay on-chain, and a vault can pin one model hash.
6. **The trusted setup was run by us, by one party.** Whoever holds a Groth16 setup's secret could forge proofs. **The damage is bounded but real:** a forged proof can only trigger an *exit to the owner*, never a transfer elsewhere, and AI-alarm exits pay no tip, so the forger gains nothing. The owner loses yield until they go back in. If Hatch vaults were a large share of one pool, forced exits of all of them at once could drain its cash and start a run on that pool. The admin key has the same power by proposing an always-alarm model, after the public delay (60 blocks on testnet); new vaults pin the current model, so they ignore new models until the owner updates their rules. A multi-party setup ceremony and a multisig admin are ⏳.
7. **The AI reviewer can only say no.** An LLM reading public facts is useful for spotting a pool that looks wrong, but it shouldn't move money. Its verdict can block moves *into* a pool (tier 2), never trigger an exit or a transfer. Each verdict is signed with the sha256 of the exact facts it read.
8. **Training data is real mainnet history plus made-up attacks.** About 7 days of Blend V2 mainnet events (24,042 events from 2 pools, ledgers 66,015,999–66,136,916, [backtest/blend-history.json](backtest/blend-history.json)), rebuilt into one snapshot per ledger. Four kinds of attack were added to copies: fake price, cash drain, bad debt, run. YieldBlox's pool was left out. Rare real events (one real heavy-borrowing burst at 90% utilization) set the alarm bar, which is why the bar is high.
9. **Our own Blend world on testnet.** Blend has one public pool on testnet, and Autopilot needs at least two to move between. We deployed Blend's **exact** pool, backstop, emitter and pool-factory Wasm (the same code hashes as Blend's mainnet install), with our own test tokens, price feed and two pools: Harbor (1% base rate) and Meadow (3%). Blend's own testnet pool is on the list too. **The test price feed follows the real market:** every hour the watcher reads the last hourly close of XLM/USDC (Circle's USDC) on Stellar's own exchange on mainnet, and moves the feed toward it by at most 5% per refresh, so a feed update can never look like the 20% jump the smallest rule exits on. HUSDC stays at $1. Storm, the drill pool, keeps a fixed $0.10 so drills crash and restore a known price.
10. **Vercel hosts only the web app.** The app is static: it reads the chain from your browser and your wallet signs. The watcher bot needs an always-on machine (any VPS or a home server); If it's down, the public rules still work and any watcher can trigger them, and owners can always withdraw. **AI exits stop** until it's back, because only Hatch's watcher holds the model and proving key today. After about an hour without a pool snapshot, the price-jump and share-drop checks have nothing recent to compare against until some watcher records one.

## Try it
1. Open [hatch-plum.vercel.app](https://hatch-plum.vercel.app) and switch your wallet (Varial (formerly Freighter), xBull, Lobstr, Albedo, Hana…) to **Testnet**. Get test XLM from [Stellar Lab's faucet](https://lab.stellar.org/account/fund?$=network$id=testnet).
2. **Set up:** choose an amount and your pools, keep the defaults (move only for ≥0.5% a year more, sustained over 2 hours, at most 3 moves a week, out on a 50% price jump), and sign twice.
3. **Home** shows your vault, the rate it's earning, and every move or exit with a link to the transaction.

Before you connect, every page shows real public data: live pools, the replay, and the signed reviews.

## Screens

| Set up a vault (no wallet needed to try) | Watchers: who's watching, and a compose builder |
|---|---|
| <img src="docs/images/app-setup.png" alt="Set up your vault: choose pools with live rates and risk notes, then set move rules." width="100%"> | <img src="docs/images/app-watchers.png" alt="Watchers tab: how a watcher knows your rules, the 3 watchers working now, and the live watcher screen." width="100%"> |

> To edit a diagram, open its `.excalidraw.svg` file from [`docs/images/`](docs/images) in [Excalidraw](https://excalidraw.com). When you export, choose SVG and turn on **Embed scene**.

## Run everything

Needs Rust (on Windows the GNU toolchain), the Stellar CLI and Node 22+ (Node runs the `.ts` files directly).

```
stellar contract build
cd contracts/tests && cargo test --release && cd ../..
npm install
npm run test:js
npm run app
```

`npm run app` serves the web app at http://localhost:5180. Contract addresses come from [deployments.testnet.json](deployments.testnet.json).

**Run a watcher bot.** Anyone can, with no sign-up: it talks only to Stellar, finds every vault through the factory, and each vault checks every rule itself. Three steps with Docker:
1. Download [compose.yml](app/public/watcher/compose.yml) (also on the site, under Pools → Run a watcher) into an empty folder.
2. Make a funded testnet key just for the watcher (`stellar keys generate my-watcher --network testnet --fund`, then `stellar keys show my-watcher`; or Stellar Lab → generate a keypair → fund with Friendbot). Put `HATCH_BOT_SECRET=S...` in a `.env` file next to compose.yml, which keeps the secret out of the YAML. It only pays fees.
3. `docker compose up -d`, then `docker compose logs -f` to see it working. "not now" lines are normal: no rule was true, so nothing was sent.

**Watch it live:** `docker compose exec watcher node bot/view.ts` opens the watcher's animated screen (a hatchling scanning your pools, their status and last record, how many watchers are working, recent exits and moves); Ctrl+C leaves it, the watcher keeps running. Without Docker, `HATCH_BOT_KEY=my-watcher npm run autopilot` draws the same screen in your terminal (`HATCH_PLAIN=1` for plain log lines). The site's home page draws that screen from the chain too.

**How many watchers?** Recording a pool snapshot (`poke`) emits no event, so the site and the watcher read who sent the pool log's `poke` at each pool's latest and last 6 hourly snapshot ledgers (Horizon operations). That counts accounts actually doing the work, not sign-ups.

Without Docker: `HATCH_BOT_KEY=my-watcher npm run autopilot`. The image is built from [deploy/Dockerfile](deploy/Dockerfile); it holds no secrets, and a container is marked unhealthy if the bot misses rounds for 2 minutes.

**Hatch's official watcher** adds AI proofs (the private model files are mounted read-only) and testnet price-feed upkeep. Secrets come from the shell or the host's secret store, never from a file ([deploy/.env.example](deploy/.env.example) lists the names):
```
HATCH_BOT_SECRET=... HATCH_ORACLE_SECRET=... docker compose -f deploy/compose.yml up -d --build
```
| Setting | What it turns on |
|---|---|
| `HATCH_BOT_KEY` / `HATCH_BOT_SECRET` | The watcher's account (Stellar CLI key name, or a secret in the environment) |
| `HATCH_MODEL_DIR` (default `zk/secret`) | Tier 1. Needs the private model files; without them the bot runs tiers 0 and 2 only |
| `HATCH_REVIEWER_KEY` + Claude credentials | Tier 2. The key must be the reviewer set in `hatch_review` |
| `HATCH_ORACLE_KEY` / `HATCH_ORACLE_SECRET` | Testnet only: moves Hatch's test price feed toward the real XLM price every hour, at most 5% a step (Blend refuses prices older than a day) |
| `HATCH_RPC`, `HATCH_DEPLOYMENTS` | Another RPC or deployment file |

**Tier 2 (AI review)** calls Claude (`claude-opus-5-6`) through the official Anthropic SDK with structured JSON output. It is off unless credentials are set:
```
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```
The facts behind each verdict are saved to `bot/reviews/<sha256>.json`, so the on-chain fingerprint can be checked against them.

**Rebuild the model** (writes to `zk/secret/`, which is never committed):
```
node backtest/fetch-blend-history.ts backtest/blend-history.json
cd zk && cargo run --release -- dataset ../backtest/blend-history.json data.json <seed>
```
Then `train` (fits the forest and sets the alarm bar), `setup` (makes the proving and verifying keys) and `score` / `prove`; each command's arguments are in [zk/src/main.rs](zk/src/main.rs).

**Deploy your own copy to testnet** (resumable; writes `deployments.testnet.json`):
```
npm run deploy:autopilot
```

## Testnet deployment
| Contract | Address |
|---|---|
| Factory | [`CA6FVO4OCN7YHXTAMF6BZNLDWTO54DED3OB5D5FWRLMLFOSSN3SSMQ5W`](https://stellar.expert/explorer/testnet/contract/CA6FVO4OCN7YHXTAMF6BZNLDWTO54DED3OB5D5FWRLMLFOSSN3SSMQ5W) |
| Memory | [`CCU5V5ZNW23334OOUZCPMGLYMPSQXCMTGA2QWHNNSVTNWMJU2TATH32B`](https://stellar.expert/explorer/testnet/contract/CCU5V5ZNW23334OOUZCPMGLYMPSQXCMTGA2QWHNNSVTNWMJU2TATH32B) |
| Proof checker | [`CAX6JBSLP2UXWIRLVBHXZVV772V7UN623VBVACCOMA26KWDOHQK3MWPY`](https://stellar.expert/explorer/testnet/contract/CAX6JBSLP2UXWIRLVBHXZVV772V7UN623VBVACCOMA26KWDOHQK3MWPY) |
| Review | [`CAD4NS64O5YOU7V2HKSDYUBAWMGWZFLZQCOPOOFRFYH27DK2WKP6H6LK`](https://stellar.expert/explorer/testnet/contract/CAD4NS64O5YOU7V2HKSDYUBAWMGWZFLZQCOPOOFRFYH27DK2WKP6H6LK) |
| Harbor pool (Blend V2 code) | [`CBCSZFHUDA66JNQYO62I2RG7CD4GHHZYKGH5VETUI4LHA6GMGU3CGZHD`](https://stellar.expert/explorer/testnet/contract/CBCSZFHUDA66JNQYO62I2RG7CD4GHHZYKGH5VETUI4LHA6GMGU3CGZHD) |
| Meadow pool (Blend V2 code) | [`CAL3D3P7DMKUGVHIVRFPWXMF73YZB5P2X4Z4GDY2QYZE2H7JDNNFRZCJ`](https://stellar.expert/explorer/testnet/contract/CAL3D3P7DMKUGVHIVRFPWXMF73YZB5P2X4Z4GDY2QYZE2H7JDNNFRZCJ) |
| Blend's own testnet pool | [`CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF`](https://stellar.expert/explorer/testnet/contract/CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF) |
| Test price feed (admin-only) | [`CDYLFLW2PCH3PNBILKX6RW6ZLJY776FMLCBCLOSIKVLREWLB2JXDMHPT`](https://stellar.expert/explorer/testnet/contract/CDYLFLW2PCH3PNBILKX6RW6ZLJY776FMLCBCLOSIKVLREWLB2JXDMHPT) |

Model: `4c20a4432af14f8bb93a93fcac2f756fc3e43a4fb28a7cf6e8749168357ed231`, verifying key in [zk/models/](zk/models).

## Verify it yourself
Build first (`stellar contract build`), then from `contracts/tests`:

| Claim | Test |
|---|---|
| Moves happen only when every rule holds (list, gain, cooldown, history) | `cargo test --release moves_only_when_the_rules_hold` |
| The review can block moves in, but can't move money or exit | `cargo test --release review_can_block_moves_in_but_not_move_money` |
| A price jump exits, and only the owner is paid | `cargo test --release exits_on_a_price_jump_and_pays_only_the_owner` |
| A proven model alarm exits; forged proofs and wrong inputs are rejected | `cargo test --release exits_on_a_proven_model_alarm_and_rejects_fakes` |
| A pool short of cash gives a partial exit that finishes later | `cargo test --release partial_exit_when_cash_runs_out_then_finishes` |
| Only the owner can deposit, withdraw or change rules | `cargo test --release only_the_owner_controls_money` |
| The owner gets out when the pool is short of cash (`exit_now`) | `cargo test --release owner_gets_out_when_the_pool_is_short_of_cash` |
| A whole exit pays at most one tip, however many steps | `cargo test --release many_small_exit_steps_still_pay_one_tip` |
| Rules are bounded, and a move must pay for its tip | `cargo test --release rules_are_bounded_and_moves_must_pay_for_themselves` |
| The YieldBlox replay (needs the 57 MB snapshot and the private proving key; see [docs/BACKTEST.md](docs/BACKTEST.md)) | `cargo test --release yieldblox -- --nocapture` |
| Watcher decisions | `npm run test:js` |

## Limitations
- **The AI model misses YieldBlox's fake price** by 3% of its bar and fires on the drain instead (above). Keep the public rules on; they are always on in the app.
- **Tiny test pools look like attacks.** Harbor and Meadow hold 3,000 XLM each, so a 100 XLM deposit and withdrawal within seconds is a 3% cash swing, which the mainnet-trained model reads as a run. It alarmed live while we tested the app. The bot's proof on the stored history didn't hold, so no exit happened, but on pools this small, false alarms are possible. Blend's mainnet pools hold thousands of times more.
- **A false alarm causes a real exit.** The money lands in your wallet and you lose yield until you go back in.
- **It races the attacker.** An attack that lands in one transaction can't be front-run by any watcher.
- **Testnet fees:** creating a vault deploys a contract, so create + deposit + withdraw cost about 17 test XLM in our run.
- **The trusted setup is single-party** (Key decision 6), and **the model is private** (Key decision 5).
- **Withdrawals need cash.** A pool that is 100% lent out can't pay anyone; Autopilot exits partially and finishes later.
- ⏳ **Not built:** a CLI for Autopilot vaults (the CLI in `cli/` covers v1), mainnet deployment, a multi-party setup, more assets than XLM in the app.

## Also in this repo: Hatch v1
Standing evacuation orders: sign one Soroban authorization once, and any keeper can withdraw you on an on-chain alarm. Deployed and tested on testnet, with its own replay (Bob, above). See [V1.md](docs/V1.md).

## Built during the hackathon
To be filled honestly at submission: what was written during Full Orbit, what was reused, and how AI assistants were used.

## Upgrades
Hatch's contracts have no upgrade function. A new vault build gets a new factory; vaults made by older factories keep their code, and the site and watchers read every factory listed in `deployments.testnet.json` (`factory` plus `old_factories`).
