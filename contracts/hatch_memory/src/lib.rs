//! hatch_memory: a lending pool's recent history, kept on-chain so contracts can
//! check claims about the past. Contracts can't read old ledgers, so anyone may
//! `poke(pool)` to record a snapshot (at most one per ledger).
//!
//! Two rings per pool:
//! - fast: the last FAST_LEN full reserve snapshots (the model's inputs)
//! - slow: each reserve's value-per-share (`b_rate`) every ≥ SLOW_GAP ledgers
//!   (realized yield over days, for moves)
#![no_std]
use hatch_model::{features, ReserveSnap, N_FEATURES};
use soroban_sdk::{contract, contractclient, contractimpl, contracttype, Address, Env, Symbol, Vec};

pub const MIN_GAP: u32 = 1; // one per ledger: nobody can block a fresh snapshot
/// A proof may use any two stored snapshots whose newer one is at most this old.
pub const PROOF_AGE: u32 = 120; // ~10 minutes
pub const MAX_STALE: u32 = 720; // ~1 hour: an older baseline is refused
pub const SLOW_GAP: u32 = 720; // ~1 hour
const FAST_LEN: u32 = 16;
const SLOW_LEN: u32 = 120; // ~5 days
const TTL: u32 = 17_280 * 30;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct PoolConfig {
    pub oracle: Address,
    pub min_collateral: i128,
    pub bstop_rate: u32,
    pub status: u32,
    pub max_positions: u32,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct ReserveConfig {
    pub index: u32,
    pub decimals: u32,
    pub c_factor: u32,
    pub l_factor: u32,
    pub util: u32,
    pub max_util: u32,
    pub r_base: u32,
    pub r_one: u32,
    pub r_two: u32,
    pub r_three: u32,
    pub reactivity: u32,
    pub supply_cap: i128,
    pub enabled: bool,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct ReserveData {
    pub d_rate: i128,
    pub b_rate: i128,
    pub ir_mod: i128,
    pub b_supply: i128,
    pub d_supply: i128,
    pub backstop_credit: i128,
    pub last_time: u64,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct Reserve {
    pub asset: Address,
    pub config: ReserveConfig,
    pub data: ReserveData,
    pub scalar: i128,
}

#[contractclient(name = "PoolClient")]
#[allow(dead_code)]
pub trait Pool {
    fn get_config(env: Env) -> PoolConfig;
    fn get_reserve_list(env: Env) -> Vec<Address>;
    fn get_reserve(env: Env, asset: Address) -> Reserve;
}

#[contractclient(name = "OracleClient")]
#[allow(dead_code)]
pub trait Oracle {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RSnap {
    pub b_rate: i128,
    pub d_rate: i128,
    pub b_supply: i128,
    pub d_supply: i128,
    pub price: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Snap {
    pub ledger: u32,
    pub status: u32,
    pub assets: Vec<Address>,
    pub reserves: Vec<RSnap>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Slow {
    pub ledger: u32,
    pub assets: Vec<Address>,
    pub b_rates: Vec<i128>,
}

/// Realized value-per-share growth of one reserve over a window.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Growth {
    pub from_ledger: u32,
    pub to_ledger: u32,
    pub b_rate_start: i128,
    pub b_rate_end: i128,
    /// true if b_rate ever went down inside the window (a loss was written off)
    pub dropped: bool,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Fast(Address),
    Slow(Address),
}

#[contract]
pub struct HatchMemory;

#[contractimpl]
impl HatchMemory {
    /// Record the pool's state if enough ledgers passed. Returns whether it stored
    /// anything. Anyone may call; a pool that can't be read stores nothing.
    pub fn poke(e: Env, pool: Address) -> bool {
        let fk = Key::Fast(pool.clone());
        let mut fast: Vec<Snap> = e.storage().persistent().get(&fk).unwrap_or(Vec::new(&e));
        let Some(now) = live_snap(&e, &pool, fast.last().as_ref()) else { return false };
        let mut stored = false;
        if fast.last().map_or(true, |s| now.ledger >= s.ledger + MIN_GAP) {
            fast.push_back(now.clone());
            while fast.len() > FAST_LEN {
                fast.pop_front();
            }
            e.storage().persistent().set(&fk, &fast);
            e.storage().persistent().extend_ttl(&fk, TTL, TTL);
            stored = true;
        }
        let sk = Key::Slow(pool.clone());
        let mut slow: Vec<Slow> = e.storage().persistent().get(&sk).unwrap_or(Vec::new(&e));
        if slow.last().map_or(true, |s| now.ledger >= s.ledger + SLOW_GAP) {
            let mut b = Vec::new(&e);
            for r in now.reserves.iter() {
                b.push_back(r.b_rate);
            }
            slow.push_back(Slow { ledger: now.ledger, assets: now.assets.clone(), b_rates: b });
            while slow.len() > SLOW_LEN {
                slow.pop_front();
            }
            e.storage().persistent().set(&sk, &slow);
            e.storage().persistent().extend_ttl(&sk, TTL, TTL);
            stored = true;
        }
        stored
    }

    /// The pool right now (not stored).
    pub fn live(e: Env, pool: Address) -> Option<Snap> {
        let last = Self::latest(e.clone(), pool.clone());
        live_snap(&e, &pool, last.as_ref())
    }

    pub fn latest(e: Env, pool: Address) -> Option<Snap> {
        let fast: Vec<Snap> = e.storage().persistent().get(&Key::Fast(pool)).unwrap_or(Vec::new(&e));
        fast.last()
    }

    pub fn history(e: Env, pool: Address) -> Vec<Slow> {
        e.storage().persistent().get(&Key::Slow(pool)).unwrap_or(Vec::new(&e))
    }

    /// The model inputs for `asset` in `pool`, from the last two stored snapshots.
    /// They only change when someone pokes, so a proof made from them stays valid
    /// until the next poke. None if fewer than two snapshots, the newest is older
    /// than MAX_STALE, the reserve list changed, or the asset is not a reserve.
    pub fn features(e: Env, pool: Address, asset: Address) -> Option<Vec<i64>> {
        let fast: Vec<Snap> = e.storage().persistent().get(&Key::Fast(pool)).unwrap_or(Vec::new(&e));
        let n = fast.len();
        if n < 2 {
            return None;
        }
        let (prev, now) = (fast.get_unchecked(n - 2), fast.get_unchecked(n - 1));
        if e.ledger().sequence() > now.ledger + MAX_STALE {
            return None;
        }
        pair_features(&e, &prev, &now, &asset)
    }

    /// The model inputs from two stored snapshots, taken at ledgers `from` < `to`.
    /// Extra pokes can't invalidate a proof: any stored pair counts while `to` is
    /// at most PROOF_AGE ledgers old and the pair spans at most MAX_STALE ledgers.
    pub fn pair(e: Env, pool: Address, asset: Address, from: u32, to: u32) -> Option<Vec<i64>> {
        if from >= to || to - from > MAX_STALE || e.ledger().sequence() > to + PROOF_AGE {
            return None;
        }
        let fast: Vec<Snap> = e.storage().persistent().get(&Key::Fast(pool)).unwrap_or(Vec::new(&e));
        let (mut a, mut b) = (None, None);
        for s in fast.iter() {
            if s.ledger == from { a = Some(s.clone()); }
            if s.ledger == to { b = Some(s); }
        }
        pair_features(&e, &a?, &b?, &asset)
    }

    /// Same as `features`, but the newest side is the pool right now (not stored).
    /// For watchers deciding whether to poke; proofs use `features`.
    pub fn live_features(e: Env, pool: Address, asset: Address) -> Option<Vec<i64>> {
        let prev = Self::latest(e.clone(), pool.clone())?;
        let now = live_snap(&e, &pool, Some(&prev))?;
        if now.ledger <= prev.ledger || now.ledger > prev.ledger + MAX_STALE {
            return None;
        }
        pair_features(&e, &prev, &now, &asset)
    }

    /// Value-per-share growth of `asset` in `pool` from the oldest slow snapshot at
    /// least `window` ledgers old up to now. None if history doesn't reach back.
    pub fn growth(e: Env, pool: Address, asset: Address, window: u32) -> Option<Growth> {
        let now = live_snap(&e, &pool, None)?;
        let idx = now.assets.first_index_of(&asset)?;
        let end = now.reserves.get(idx)?.b_rate;
        let slow = Self::history(e.clone(), pool);
        let cutoff = now.ledger.checked_sub(window)?;
        let mut start: Option<(u32, i128)> = None;
        let mut prev: Option<i128> = None;
        let mut dropped = false;
        for s in slow.iter() {
            let Some(i) = s.assets.first_index_of(&asset) else { continue };
            let b = s.b_rates.get_unchecked(i);
            if start.is_none() {
                if s.ledger > cutoff {
                    return None; // history starts too late
                }
            }
            if s.ledger <= cutoff {
                start = Some((s.ledger, b));
                prev = Some(b);
                dropped = false; // only the window counts
                continue;
            }
            if let Some(p) = prev {
                dropped |= b < p;
            }
            prev = Some(b);
        }
        let (from_ledger, b_rate_start) = start?;
        if let Some(p) = prev {
            dropped |= end < p;
        }
        Some(Growth { from_ledger, to_ledger: now.ledger, b_rate_start, b_rate_end: end, dropped })
    }
}

fn pair_features(e: &Env, prev: &Snap, now: &Snap, asset: &Address) -> Option<Vec<i64>> {
    if prev.assets != now.assets {
        return None;
    }
    let watched = now.assets.first_index_of(asset)? as usize;
    let n = (now.reserves.len() as usize).min(16);
    let mut p = [ReserveSnap::default(); 16];
    let mut q = [ReserveSnap::default(); 16];
    for i in 0..n {
        p[i] = to_model(&prev.reserves.get_unchecked(i as u32));
        q[i] = to_model(&now.reserves.get_unchecked(i as u32));
    }
    let f: [i64; N_FEATURES] = features(now.ledger - prev.ledger, &p[..n], &q[..n], watched);
    let mut out = Vec::new(e);
    for x in f {
        out.push_back(x);
    }
    Some(out)
}

fn to_model(r: &RSnap) -> ReserveSnap {
    ReserveSnap { b_rate: r.b_rate, d_rate: r.d_rate, b_supply: r.b_supply, d_supply: r.d_supply, price: r.price }
}

/// The pool now. A price the oracle can't give right now keeps `last`'s price for
/// that reserve, so a feed going quiet never reads as a move to or from zero.
fn live_snap(e: &Env, pool: &Address, last: Option<&Snap>) -> Option<Snap> {
    let p = PoolClient::new(e, pool);
    let Ok(Ok(cfg)) = p.try_get_config() else { return None };
    let Ok(Ok(list)) = p.try_get_reserve_list() else { return None };
    let oracle = OracleClient::new(e, &cfg.oracle);
    let mut reserves = Vec::new(e);
    for a in list.iter() {
        let Ok(Ok(r)) = p.try_get_reserve(&a) else { return None };
        let price = match oracle.try_lastprice(&Asset::Stellar(a.clone())) {
            Ok(Ok(Some(pd))) if pd.price > 0 => pd.price,
            _ => last
                .and_then(|l| l.assets.first_index_of(&a).and_then(|i| l.reserves.get(i)))
                .map_or(0, |r| r.price),
        };
        let d = r.data;
        reserves.push_back(RSnap { b_rate: d.b_rate, d_rate: d.d_rate, b_supply: d.b_supply, d_supply: d.d_supply, price });
    }
    Some(Snap { ledger: e.ledger().sequence(), status: cfg.status, assets: list, reserves })
}
