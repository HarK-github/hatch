//! hatch_model: the pool features and the tree-ensemble shape shared by the
//! on-chain memory contract, the prover and the trainer. Pure integer maths, no
//! dependencies, so every side computes bit-identical numbers.
#![no_std]

/// Number of model inputs.
pub const N_FEATURES: usize = 8;
/// Features are clamped to ±FEATURE_LIMIT so they fit the circuit's range checks.
pub const FEATURE_LIMIT: i64 = (1 << 39) - 1;
/// Offset that makes every feature non-negative inside the circuit.
pub const FEATURE_OFFSET: i64 = 1 << 40;
/// Tree depth (complete binary trees: 15 split nodes, 16 leaves).
pub const DEPTH: usize = 4;
pub const NODES: usize = (1 << DEPTH) - 1;
pub const LEAVES: usize = 1 << DEPTH;

pub const BPS: i128 = 10_000;
pub const SCALAR_12: i128 = 1_000_000_000_000;

/// Human names, index-aligned with the feature vector.
pub const FEATURE_NAMES: [&str; N_FEATURES] = [
    "ledgers since last snapshot",
    "largest price move of any reserve (bps)",
    "largest deposit surge in another reserve (bps)",
    "borrow growth of the watched asset (bps)",
    "utilization of the watched asset (bps)",
    "utilization change (bps)",
    "cash change of the watched asset (bps)",
    "value-per-share change (parts per billion)",
];

/// One reserve at one moment. `price` is the pool oracle's price (any fixed decimals,
/// only ratios are used). Fields mirror Blend V2 `ReserveData`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ReserveSnap {
    pub b_rate: i128,
    pub d_rate: i128,
    pub b_supply: i128,
    pub d_supply: i128,
    pub price: i128,
}

impl ReserveSnap {
    pub fn supplied(&self) -> i128 {
        self.b_supply * self.b_rate / SCALAR_12
    }
    pub fn borrowed(&self) -> i128 {
        self.d_supply * self.d_rate / SCALAR_12
    }
    pub fn util_bps(&self) -> i128 {
        let s = self.supplied();
        if s <= 0 { 0 } else { self.borrowed() * BPS / s }
    }
}

fn clamp(x: i128) -> i64 {
    let l = FEATURE_LIMIT as i128;
    (if x > l { l } else if x < -l { -l } else { x }) as i64
}

fn change_bps(old: i128, new: i128) -> i128 {
    if old <= 0 {
        if new > 0 { BPS * 100 } else { 0 }
    } else {
        (new - old) * BPS / old
    }
}

/// The model inputs for one pool. `prev`/`now` are index-aligned reserve lists,
/// `watched` is the index of the vault's asset, `dt` the ledgers between them.
pub fn features(dt: u32, prev: &[ReserveSnap], now: &[ReserveSnap], watched: usize) -> [i64; N_FEATURES] {
    let n = if prev.len() < now.len() { prev.len() } else { now.len() };
    let mut price_move: i128 = 0;
    let mut surge: i128 = 0;
    for i in 0..n {
        let (p, q) = (&prev[i], &now[i]);
        if p.price > 0 && q.price > 0 {
            let m = change_bps(p.price, q.price).abs();
            if m > price_move { price_move = m; }
        }
        if i != watched {
            let s = change_bps(p.supplied(), q.supplied());
            if s > surge { surge = s; }
        }
    }
    let (p, q) = if watched < n { (prev[watched], now[watched]) } else { (ReserveSnap::default(), ReserveSnap::default()) };
    let cash_p = p.supplied() - p.borrowed();
    let cash_q = q.supplied() - q.borrowed();
    let brate_ppb = if p.b_rate > 0 { (q.b_rate - p.b_rate) * 1_000_000_000 / p.b_rate } else { 0 };
    [
        clamp(dt as i128),
        clamp(price_move),
        clamp(surge),
        clamp(change_bps(p.borrowed(), q.borrowed())),
        clamp(q.util_bps()),
        clamp(q.util_bps() - p.util_bps()),
        clamp(change_bps(cash_p, cash_q)),
        clamp(brate_ppb),
    ]
}

/// One complete binary tree. Node k splits on `feature[k]`: go right when
/// `x[feature] >= threshold`. Children of node k are 2k+1, 2k+2; leaf j is reached
/// by the bits of j (most significant first). Leaf values are non-negative.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tree {
    pub feature: [u8; NODES],
    pub threshold: [i64; NODES],
    pub leaf: [u32; LEAVES],
}

pub fn tree_leaf(t: &Tree, x: &[i64; N_FEATURES]) -> usize {
    let mut k = 0usize;
    for _ in 0..DEPTH {
        let right = x[t.feature[k] as usize] >= t.threshold[k];
        k = 2 * k + 1 + right as usize;
    }
    k - NODES
}

/// Sum of leaf values over the ensemble.
pub fn score(trees: &[Tree], x: &[i64; N_FEATURES]) -> u64 {
    trees.iter().map(|t| t.leaf[tree_leaf(t, x)] as u64).sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn price_jump_shows_up() {
        let a = ReserveSnap { b_rate: SCALAR_12, d_rate: SCALAR_12, b_supply: 1000, d_supply: 100, price: 1_0000000 };
        let mut b = a;
        b.price = 100_0000000;
        let f = features(12, &[a, a], &[a, b], 0);
        assert_eq!(f[1], 990_000);
        assert_eq!(f[0], 12);
    }
}
