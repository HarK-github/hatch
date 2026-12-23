# Stellar DeFi incidents, and whether Hatch would have helped

Checked 2026-12-22 against:
- DefiLlama's hack database (`api.llama.fi/hacks`, 1,434 records; every record whose chain list includes Stellar)
- Stellar Index incident pages (ledger-level timelines)
- BlockSec's YieldBlox write-up
- Horizon (transaction times)
- news searches for BlackWallet

"Would Hatch help" is our own reading of the timelines, not a claim from the sources.

## Summary
| Date | Incident | Loss | Type | Time between first sign and main loss | Would Hatch help? |
|---|---|---|---|---|---|
| 2026-02-22 | **YieldBlox pool on Blend V2** | ~$10.97M | Oracle manipulation (thin SDEX market) | **~5.5 min** from the first bad oracle round to the first borrow; **~9 min** to the big XLM borrow | **Yes, the main case** (see below) |
| 2026-08-25 | **Comet BLND:USDC pool** (Blend backstop) | ~$717k–908k USDC | AMM accounting bug (same-token swaps) | First loop 03:51, largest wave from 04:08, last loop 16:56 (**~13 hours**) | **Partly.** Direct LP holders could exit after the first loop; backstop depositors can't, because Blend's backstop withdrawals queue for 17 days (`Q4W_LOCK_TIME`) |
| 2026-12-06 | **Aquarius pools with Ultra Stellar yield tokens** | ~$119.6k | Missing input validation | Not checked | **No user case.** All the lost liquidity belonged to Ultra Stellar's own accounts |
| 2018-01-13 | **BlackWallet** (web wallet) | ~$400k XLM | DNS hijack of the website | n/a | **Not directly.** BlackWallet was a web wallet where users typed their secret keys into the site, so the hijacked page stole the keys themselves. A saved exit kit would not have helped. It only shows that Stellar frontends do get hijacked |
| 2023-09-12 / 2026-11-02 | CoinEx, Mercado Bitcoin (multi-chain, Stellar included) | $55M / $40M | Custodial exchange key or logic failures | — | **No.** Custodial exchanges are out of scope |

None of these were caused by Soroban core or Blend core-contract flaws. YieldBlox was a pool-operator oracle choice; Comet was a bug in the AMM contract. This matters for the pitch: **the risk sits in the many pools, oracles and AMMs around the core protocol**, and depositors can't audit each one.

## YieldBlox, Feb 22, 2026: ledger timeline (Stellar Index, Horizon, BlockSec)
| UTC | Ledger | Event |
|---|---|---|
| 23:38:51 (21 Feb) | 61,339,940 | Earlier attacker activity on SDEX (BlockSec tx 1) |
| 00:04:54 | 61,340,208 | Attacker supplies 50 USTRY as collateral |
| **00:10:21** | 61,340,263 | **One buy of 0.0501 USTRY at 106.74 USDC on SDEX (~100× the market)** |
| **00:15:22** | 61,340,315 | **Reflector's round prices USTRY at 106.74**; the pool's adapter refuses it (deviation from the previous round) |
| 00:20:27 | 61,340,367 | Reflector repeats 106.74; the adapter now accepts it |
| **00:20:50** | 61,340,371 | **First borrow: 14,000 USDC** |
| 00:22:09 | 61,340,384 | Borrow: 1,000,196 USDC |
| **00:24:27** | 61,340,408 | **Borrow: 61,249,278 XLM** (the bulk of the loss) |
| 01:52–03:10 | — | Bad debt is socialised onto suppliers: **XLM suppliers lose 52.48%, USDC suppliers 13.97%** |

**What a Hatch alarm sees:** `Reflector.prices(USTRY, 2)` shows a ~100× jump in **one round**, readable on-chain from **00:15:22**.
- A standing order with the alarm "any collateral asset of this pool moves > 50% in one oracle round" fires at 00:15:22.
- That's **~5.5 minutes (~65 ledgers) before the first borrow** and **~9 minutes before the XLM borrow**. That's enough for a keeper bot, which only needs one ledger.
- The pool's withdrawals were still open then; liquidity was taken only by the borrows.

**Caveats:**
- A smarter attacker could do the pump, oracle update and borrow faster. The time window is a property of *this* attack, not a guarantee.
- If every supplier evacuates, the attacker simply borrows less. That's a good outcome, but the "money saved" number can't be computed exactly.

## Comet, Aug 25, 2026 (Stellar Index)
- 03:51:02, first loop (caller nets 46,372 USDC). 03:59 a second caller. 04:08 a third caller starts 22 loops (524,798 USDC). A second wave at 11:14. The last loop at 16:56.
- **Alarm signal:** the pool's *recorded* USDC reserve falls below its *actual* USDC balance (the bug's fingerprint), or the LP token's value drops > X% in one ledger. Either is readable after the first loop.
- **Limit:** most LP tokens were held by Blend's Backstop V2. Backstop depositors withdraw through a 17-day queue, so an instant evacuation can't help them. It does help anyone holding Comet LP directly.

## Ethereum frontend incidents (context only)
Curve (Aug 2022), Balancer (Sep 2023), Ledger Connect Kit (Dec 2023), Polymarket (Oct 2026), Name.com registrar (Oct 2026).
- These are widely reported, but **not re-verified** here. Verify each before citing it.
- They show frontend hijacks are a recurring attack class. BlackWallet is the Stellar example.
