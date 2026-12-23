# Hatch Autopilot — Blind User Feedback (Chrome)

- **Date:** 2026-12-23
- **URL tested:** `http://localhost:5180/` (desktop + `375×812` mobile emulation)
- **Method:** Fresh blind Chrome subagent with **zero access to local files/code** and **no prior context** about Hatch, Stellar, Blend, or ZK proofs.
- **State during test:** Wallet `GC3W…GMSX` (`9,699.41 XLM`) connected; existing vault `CBZY…I7JL` at `0 XLM` (3 past transactions in `WHAT HAPPENED`). No transactions signed and wallet not disconnected.

---

## 1. What Worked Immediately
- **5–10 s comprehension:** Understood the product quickly as *"an automated savings helper for XLM on Stellar"* using your own smart contract vault instead of handing funds to a company.
- **Plain-English analogies landed:** *"Smart piggy bank with a fire alarm"* and *"night guard who can press a fire alarm, but has no key to the vault"* made the core idea click faster than typical DeFi apps.
- **Standout UX:** The Dashboard's `Change` rules form dynamically updates **`WHAT YOU'D SIGN`** and **`Would these rules have saved you in the YieldBlox attack (Feb 2026)?`** as you change settings.
- **Honest framing:** Soft, calm visual design (not dark/neon), `EXAMPLE · NOT A LIVE VAULT` labels, `Skewed testnet rate` flag on Blend TestnetV2, clear explanation for Harbor/Meadow, and candidly admitting the AI alarm alone fired **37 blocks late**.
- **Strong mobile layout (`375×812`):** Zero horizontal overflow (`scrollWidth === 375`) on both Home and Dashboard (including expanded toggles/code boxes), stacked card tables, and clean collapsible `Menu`.
- **Working basics:** Chart rate hover tooltips work, `/watcher/compose.yml` returns `200 text/yaml`, empty `Add XLM` submit shows `"Enter how much XLM to add."`, and explorer links resolve to Stellar Expert.

---

## 2. Bugs & UI Glitches Found
- [ ] **High — State/trust bug on `Approve in vault →` (`#/dashboard?pool=…`):**
  - Clicking `Approve in vault →` on `Blend TestnetV2` checks Blend in the edit drawer (expected), **but also updates the read-only `YOUR RULES → Pools` summary and `POOLS ON YOUR LIST` table before anything is signed.**
  - Clicking **`Cancel`** does **not** revert it while `?pool=…` remains in the URL.
  - While auto-opened via `?pool=…`, the toggle button still reads **`Change`** instead of **`Close`**.
  - Only clicking **`Dashboard`** in the nav (clearing `?pool=…`) restores the real on-chain rules (`Harbor or Meadow`).
- [ ] **Medium — Clipped `Testnet (i)` popover on desktop:** Opening `Testnet` in the top-right header opens a left-aligned popover clipped off the right viewport edge (`"Tes..."`, `"worth re..."`). Needs right alignment like the wallet menu next to it.
- [ ] **Medium — Clipped tooltip & nested scrollbars in 3-row pools table:** Hovering `(i)` next to `"Skewed testnet rate"` cuts off the bottom line inside `.table-wrap`, and the 3-row desktop table displays both vertical and horizontal scrollbars.
- [ ] **Medium — Internal dev checklist leaked on `Mainnet (pending)`:** Displays `deployments.mainnet.json`, `npm run deploy:mainnet --confirm-mainnet`, `hatch_zk`, and `"Before real deposits: disclose..."` like an internal TODO list. Switching to Mainnet from `#/dashboard` also kicks users back to `#/home`.
- [ ] **Low — Chart title overlap & alignment:**
  - Hover tooltip (`4.57% a year · 4 h ago`) overlaps the `"Meadow (Hatch test pool)"` chart title.
  - On desktop, `Blend TestnetV2 (Blend's own)` wraps `"last 1 h avg: 236.03%"` to a second line, shifting its chart lower than Harbor and Meadow.
  - Dashboard table shows `"11 h avg"` while the chart above says `"last 1 h avg"` over ~6 hours.
  - Rolling X-axis labeled `"under an hour ago"` as `"now"` and briefly skipped `2 h ago` (`3 h ago` → `1 h ago`).
- [ ] **Low — Mobile sticky-header anchor spacing:** Jumping to `#/record` or `#/pools` on mobile lands the section eyebrow flush against the sticky header's bottom border (needs more `scroll-margin-top`).
- [ ] **Low — Missing conveniences:** No `Max` button on `XLM to add`, no copy-address or Stellar Expert link in the wallet dropdown, and bare footer (no GitHub/docs, team, Terms/Privacy, security/audit links).
- [ ] **Low — External console warning:** `Failed to restore Stellar MetaMask session: TransportTimeoutError: Transport request timed out`.

---

## 3. Watcher Bot Feedback (Focused Check)
### What was clear
- Understood what the bot does, why it cannot steal funds (vault re-checks every rule; exits pay only the owner), and the `0.1 XLM` move incentive.
- Saw live pool-recording proof: hero `Watcher live · checked 5s ago` pill, `Last pool snapshot 20s ago (block …) · 3/3 pools recorded · 2 vaults watched`, ticking `LAST CHECKED` timestamps, and clickable block links.

### What was NOT clear or felt invisible
- [ ] **Multi-user & congestion behavior unexplained:** Unclear how a bot handles 100+ vaults triggering at once, exit ordering/races, whether multiple bots compete for the `0.1 XLM` reward, and whether `0.1 XLM` applies to emergency exits too *(in `hatch_vault`, yes, capped at 1% of what's rescued)*.
- [ ] **Anti-griefing unexplained:** Skeptical whether a greedy bot could ping-pong funds back and forth to farm `0.1 XLM` fees (need to explicitly explain `min_gain_bps` + `min_hold` + `cooldown` + `max_moves_week`).
- [ ] **No proof of evaluation on *your* vault:** Timestamps only show `hatch_memory` pool pokes, not that a bot checked `CBZY…I7JL`. No watcher wallet address or active bot count shown to inspect on-chain.
- [ ] **Tier 1 (AI alarm) status is ambiguous:** Card says `On-chain` (verifier exists) rather than `Active` / `Live` — zero heartbeat proving the off-chain prover is running right now.
- [ ] **`Live checks` & `Move bar` hidden at `0 XLM`:** The blind user never saw either panel because its vault was `Not in a pool` (`0 XLM`). Consider showing a preview or rule readout even when idle.
- [ ] **Chart overlays felt subtle / misleading:**
  - The green `Bot snapshot` tick icon in the legend is too faint.
  - The 6 vertical green ticks along the chart bottom looked like ordinary X-axis ticks.
  - Seeing only **6 ticks over 6 hours** clashed with *"recorded every minute"* copy (ticks plot the hourly ring, not fast snapshots). Label honestly as `Hourly snapshot`.
  - Hovering didn't display snapshot/bot-check timestamps or block numbers, and with no moves/exits/flags in 7 days, those dots never rendered.
- [ ] **No clickable past bot tx:** With 0 moves/exits in the last 7 days, `RECENT WATCHER WORK` was empty — linking even one real past testnet move/exit tx would prove end-to-end execution.
- [ ] **Silent downtime concern:** No mention of alerts/notifications if the watcher server goes offline overnight.

---

## 4. Clarity, Jargon & Wording Drift
- **Missing GitHub link:** Copy mentions `cargo test --release yieldblox -- --nocapture` and *"ready in the repo"*, with no repo link anywhere on the site (`VITE_REPO_URL` unset).
- **Attack replay gaps:**
  - Unclear who **"Bob" / "Saved instructions"** is and whether Hatch offers that feature today.
  - Starting deposits aren't listed beside exit totals (`1,280,238.73 XLM` vs `45.17 XLM` vs `50,007.43 XLM`), making outcomes look erratic.
  - Unclear why cash was still left for Carol after a `$10.97M` drain.
  - Cross-asset contagion isn't explained clearly (a fake `USTRY` price can drain an `XLM` depositor in the same pool).
- **Fee break-even missing:** Unclear how small a deposit can be before `0.1 XLM` per move (plus deploy/network fees) outweighs `+0.5%/yr` extra yield.
- **Paused AI reviewer prominence:** Has its own nav link, top-level section, and pool column despite showing `No signed review` everywhere on testnet.
- **Unexplained terms:** `XLM`, `Blend`, `Testnet` vs `Mainnet`, `collateral`, `liquidation auction`, `bad debt`, `runs`, `value-per-share`, `zero-knowledge proof`, `single-party Groth16 setup`, `hatch_zk`, `Reflector price round`, `USTRY`, `raw price feed` vs `pool's own price`, `bps`, `utilization`, `reserve`, `AI key`.
- **Inconsistent terms:** `block` vs `ledger`, and `watcher bot` vs `keeper`.

---

## 5. Trust Verdict ("Would I Put My Money In?")
> *"Not real money yet. It's a really thoughtful idea with a cleaner UI than most DeFi tools, but right now it's an unaudited testnet demo."*

Key unanswered questions:
1. Who built this (team, company, contact)?
2. Are the smart contracts audited?
3. Where is the source code?
4. What is the exact worst-case impact of the single-party Groth16 setup?
5. Why only 7 days of training data, and who can swap the AI model?
6. What deposit size makes sense after `0.1 XLM` move tips + network fees?
7. What happens during a bank run when utilization hits 97–100%?
8. What happens if Hatch's watcher server goes down?

---

## 6. Prioritized Fix Checklist
1. [ ] Fix `Approve in vault →` (`?pool=…`) so read-only `YOUR RULES` and `POOLS ON YOUR LIST` always reflect on-chain state until signed, and update button label to `Close` when opened via URL.
2. [ ] Right-align `Testnet` header popover, prevent table tooltip clipping & nested scrollbars, and keep chart hover tooltips clear of pool titles.
3. [ ] Rewrite `Mainnet (pending)` card in clean user-facing copy (remove leaked dev TODOs / CLI notes).
4. [ ] Set `VITE_REPO_URL` on deploy and add a concise Trust & Security section + footer links (source, audit status, Groth16 setup note, model governance, contact).
5. [ ] Clarify bot behavior: label chart ticks honestly as `Hourly snapshot` and make legend swatch clearer, show a compact check preview when vault is at `0 XLM`, explain multi-user handling + anti-griefing + exit fee cap + watcher address, and link a real past testnet bot tx when the 7-day window is quiet.
6. [ ] Add `0.1 XLM` fee break-even callout in the rules form, `Max` button on `Add XLM`, copy/explorer links in wallet dropdown, more mobile `scroll-margin-top`, and clarify replay starting deposits + cross-asset drain + `block`/`watcher bot` wording consistency.
