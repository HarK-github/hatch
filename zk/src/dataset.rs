//! Training data from real Blend mainnet history.
//!
//! Each pool's reserve state is rebuilt backwards from its current state through
//! every supply/withdraw/borrow/repay event, sampled every ledger, and priced
//! from 5-minute Horizon candles (median of the last 3 closes, like an oracle). Pairs of snapshots (1 to 720 ledgers apart) give
//! the normal samples; features come from `hatch_model::features`, the same code
//! the on-chain memory contract runs. Attack samples are copies of normal pairs
//! with an attack injected into the newer snapshot. The YieldBlox pool is excluded:
//! that attack is the held-out test.
use hatch_model::{features, ReserveSnap, SCALAR_12};
use rand::{Rng, SeedableRng};
use rand_chacha::ChaCha20Rng;
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::fs;

const YIELDBLOX_POOL: &str = "CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS";
const GRID: u32 = 1;
const PRICE_SCALE: f64 = 1e7;

#[derive(Deserialize)]
struct Hist {
    start_ledger: u32,
    end_ledger: u32,
    t0: f64,
    pools: Vec<PoolHist>,
    prices: HashMap<String, Price>,
}
#[derive(Deserialize)]
struct PoolHist {
    pool: String,
    reserves: Vec<Res>,
    events: Vec<Ev>,
}
#[derive(Deserialize)]
struct Res {
    asset: String,
    b_rate: String,
    d_rate: String,
    b_supply: String,
    d_supply: String,
}
#[derive(Deserialize)]
struct Ev {
    ledger: u32,
    kind: String,
    asset: String,
    tokens: String,
    shares: String,
}
#[derive(Deserialize)]
struct Price {
    usd: Vec<(f64, f64)>,
}

fn p(s: &str) -> i128 {
    s.parse().unwrap_or(0)
}

/// Snapshots of one pool on the grid: [grid index][reserve].
fn rebuild(h: &Hist, pool: &PoolHist) -> Vec<Vec<ReserveSnap>> {
    let n = ((h.end_ledger - h.start_ledger) / GRID) as usize + 1;
    let idx: HashMap<&str, usize> = pool.reserves.iter().enumerate().map(|(i, r)| (r.asset.as_str(), i)).collect();
    let mut cur: Vec<ReserveSnap> = pool
        .reserves
        .iter()
        .map(|r| ReserveSnap { b_rate: p(&r.b_rate), d_rate: p(&r.d_rate), b_supply: p(&r.b_supply), d_supply: p(&r.d_supply), price: 0 })
        .collect();
    let mut grid = vec![cur.clone(); n];
    // walk back: grid[g] = state after all events at ledgers ≤ ledger(g)
    let mut evs: Vec<&Ev> = pool.events.iter().collect();
    evs.sort_by_key(|e| std::cmp::Reverse(e.ledger));
    let mut k = 0;
    for g in (0..n).rev() {
        let lg = h.start_ledger + g as u32 * GRID;
        while k < evs.len() && evs[k].ledger > lg {
            let e = evs[k];
            if let Some(&i) = idx.get(e.asset.as_str()) {
                let (t, s) = (p(&e.tokens), p(&e.shares));
                let r = &mut cur[i];
                match e.kind.as_str() {
                    "supply" | "supply_collateral" => r.b_supply -= s,
                    "withdraw" | "withdraw_collateral" => r.b_supply += s,
                    "borrow" => r.d_supply -= s,
                    "repay" => r.d_supply += s,
                    _ => {}
                }
                // value per share from large events only (small ones are rounding noise)
                if s >= 1_000_000_000 {
                    match e.kind.as_str() {
                        "supply" | "supply_collateral" | "withdraw" | "withdraw_collateral" => {
                            r.b_rate = r.b_rate.min(t * SCALAR_12 / s).max(r.b_rate * 999 / 1000)
                        }
                        "borrow" | "repay" => r.d_rate = r.d_rate.min(t * SCALAR_12 / s).max(r.d_rate * 999 / 1000),
                        _ => {}
                    }
                }
                r.b_supply = r.b_supply.max(0);
                r.d_supply = r.d_supply.max(0);
            }
            k += 1;
        }
        grid[g] = cur.clone();
    }
    // prices
    for (i, r) in pool.reserves.iter().enumerate() {
        let Some(pr) = h.prices.get(&r.asset) else { continue };
        let mut j = 0;
        for g in 0..n {
            let t = h.t0 + (g as f64) * GRID as f64 * 5000.0;
            while j + 1 < pr.usd.len() && pr.usd[j + 1].0 <= t {
                j += 1;
            }
            // median of the last 3 candle closes: a pool oracle aggregates trades, so one
            // stray trade in a thin 5-minute candle is not a price the pool would see
            if j < pr.usd.len() {
                let mut w: Vec<f64> = pr.usd[j.saturating_sub(2)..=j].iter().map(|c| c.1).collect();
                w.sort_by(|x, y| x.partial_cmp(y).unwrap());
                grid[g][i].price = (w[w.len() / 2] * PRICE_SCALE) as i128;
            }
        }
    }
    grid
}

fn log_uniform(rng: &mut ChaCha20Rng, lo: f64, hi: f64) -> f64 {
    (lo.ln() + rng.gen::<f64>() * (hi.ln() - lo.ln())).exp()
}

/// Inject one attack into `now` (the newer snapshot). Returns the attack kind.
fn inject(rng: &mut ChaCha20Rng, now: &mut [ReserveSnap], watched: usize) -> &'static str {
    let n = now.len();
    let other = if n > 1 { (watched + 1 + rng.gen_range(0..n - 1)) % n } else { watched };
    match rng.gen_range(0..4) {
        0 => {
            // fake collateral price, often with the attacker loading that collateral
            let k = log_uniform(rng, 1.6, 300.0);
            now[other].price = ((now[other].price.max(1) as f64) * k) as i128;
            if rng.gen_bool(0.7) {
                now[other].b_supply += (now[other].b_supply.max(1_000_000_000) as f64 * log_uniform(rng, 0.2, 50.0)) as i128;
            }
            if rng.gen_bool(0.5) {
                drain(rng, &mut now[watched]);
            }
            "fake_price"
        }
        1 => {
            drain(rng, &mut now[watched]);
            "drain"
        }
        2 => {
            // loss written off: value per share falls
            let f = log_uniform(rng, 0.001, 0.3);
            now[watched].b_rate = ((now[watched].b_rate as f64) * (1.0 - f)) as i128;
            "bad_debt"
        }
        _ => {
            // run on cash: deposits leave until the pool is nearly fully lent out
            let w = &mut now[watched];
            let target = rng.gen_range(9_500..10_000) as i128;
            let borrowed = w.borrowed();
            if borrowed > 0 {
                let need_supplied = borrowed * 10_000 / target;
                w.b_supply = need_supplied * SCALAR_12 / w.b_rate.max(1);
            } else {
                w.b_supply = w.b_supply * rng.gen_range(5..40) / 100;
            }
            "run"
        }
    }
}

/// Borrow a large share of the remaining cash.
fn drain(rng: &mut ChaCha20Rng, w: &mut ReserveSnap) {
    let cash = w.supplied() - w.borrowed();
    if cash <= 0 {
        return;
    }
    let take = (cash as f64 * rng.gen_range(0.3..0.98)) as i128;
    w.d_supply += take * SCALAR_12 / w.d_rate.max(1);
}

pub fn run(hist: &str, out: &str, seed: u64) {
    let h: Hist = serde_json::from_str(&fs::read_to_string(hist).expect("history file")).expect("history json");
    let mut rng = ChaCha20Rng::seed_from_u64(seed);
    let dts = [1u32, 1, 2, 3, 6, 6, 12, 30, 60, 120, 360, 720];
    let (mut normal, mut attack) = (Vec::new(), Vec::new());
    let mut kinds: HashMap<&str, usize> = HashMap::new();
    let mut pools_used = Vec::new();
    for pool in &h.pools {
        if pool.pool == YIELDBLOX_POOL || pool.events.len() < 100 {
            continue;
        }
        pools_used.push(pool.pool.clone());
        let grid = rebuild(&h, pool);
        let per_pool = 30_000;
        for _ in 0..per_pool {
            let dt = dts[rng.gen_range(0..dts.len())];
            let step = (dt / GRID) as usize;
            if grid.len() <= step {
                continue;
            }
            let g = rng.gen_range(0..grid.len() - step);
            let (prev, now) = (&grid[g], &grid[g + step]);
            let watched = rng.gen_range(0..prev.len());
            if prev[watched].supplied() <= 0 || prev.iter().any(|r| r.price == 0) {
                continue;
            }
            normal.push(features(dt, prev, now, watched).to_vec());
            if rng.gen_bool(0.5) {
                let mut hit = now.clone();
                let kind = inject(&mut rng, &mut hit, watched);
                *kinds.entry(kind).or_default() += 1;
                attack.push(features(dt, prev, &hit, watched).to_vec());
            }
        }
    }
    let meta = json!({
        "source": "Blend V2 mainnet pools, every supply/withdraw/borrow/repay event in the RPC window, Horizon 5-minute candles",
        "ledgers": [h.start_ledger, h.end_ledger],
        "pools": pools_used,
        "excluded": [YIELDBLOX_POOL],
        "normal": normal.len(),
        "attack": attack.len(),
        "attack_kinds": kinds,
    });
    fs::write(out, serde_json::to_string(&json!({ "meta": meta, "normal": normal, "attack": attack })).unwrap()).unwrap();
    println!("{}", serde_json::to_string_pretty(&meta).unwrap());
}
