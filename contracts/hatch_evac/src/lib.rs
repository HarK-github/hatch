//! hatch_evac: standing evacuation orders.
//!
//! The owner arms an order and pre-signs a Soroban auth entry for
//! `hatch_evac.trigger(id)` → `<target>.<func>(<args>)` (e.g. Blend
//! `submit(owner, owner, owner, [withdraw everything])`). Any keeper may later
//! submit it. `trigger` re-checks the alarms on-chain, runs the exit, and
//! reverts unless the owner was actually paid at least `min_out`.
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    vec, Address, Bytes, BytesN, Env, Executable, IntoVal, Symbol, Val, Vec,
};

mod ext;
pub use ext::Asset;
use ext::{AmmClient, OracleClient, PoolClient, RegistryClient};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Alarm {
    /// (oracle, asset, max_bps): the last two rounds differ by more than max_bps.
    OracleJump(Address, Asset, u32),
    /// (contract, expected wasm hash): the contract now runs different code.
    CodeChanged(Address, BytesN<32>),
    /// (blend pool, min_status): pool status ≥ min_status (2 = admin on-ice, 3 = on-ice, 5 = frozen).
    PoolStatus(Address, u32),
    /// (blend pool, asset, max_bps): the reserve's utilization is above max_bps.
    Utilization(Address, Address, u32),
    /// (amm, max_bps, baseline): pool value per LP share fell by more than max_bps.
    /// `baseline` = [token balances..., lp supply], filled in by `arm`.
    AmmLoss(Address, u32, Vec<i128>),
    /// (registry, protocol): the protocol is flagged compromised (status ≥ 2).
    RegistryAlarm(Address, Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MinOut {
    pub token: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Order {
    pub owner: Address,
    /// The exit call. The owner's signed auth entry covers exactly this.
    pub target: Address,
    pub func: Symbol,
    pub args: Vec<Val>,
    pub alarms: Vec<Alarm>,
    /// true: fire when any alarm is true. false: only when all are.
    pub any_of: bool,
    /// The owner must receive at least this much of each token, or trigger reverts.
    pub min_out: Vec<MinOut>,
    pub tip_token: Address,
    pub tip: i128,
    /// Last ledger the order can fire (should match the auth entry's expiration).
    pub valid_until: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum State {
    Open = 0,
    Fired = 1,
    Cancelled = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Entry {
    pub order: Order,
    /// The owner's signed SorobanAuthorizationEntry (XDR), for keepers to submit.
    pub auth: Bytes,
    pub state: State,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NotFound = 1,
    Exists = 2,
    NotOpen = 3,
    Expired = 4,
    BadOrder = 5,
    AlarmNotMet = 6,
    ShortPaid = 7,
}

#[contractevent(topics = ["hatch", "armed"])]
pub struct Armed {
    #[topic]
    pub id: BytesN<32>,
    pub owner: Address,
    pub valid_until: u32,
}

#[contractevent(topics = ["hatch", "fired"])]
pub struct Fired {
    #[topic]
    pub id: BytesN<32>,
    pub keeper: Address,
}

#[contractevent(topics = ["hatch", "cancelled"])]
pub struct Cancelled {
    #[topic]
    pub id: BytesN<32>,
}

const BPS: i128 = 10_000;
const ONE: i128 = 1_000_000_000_000_000_000; // 1e18 fixed point
const LN2: i128 = 693_147_180_559_945_309;
const SCALAR_12: i128 = 1_000_000_000_000;

#[contract]
pub struct HatchEvac;

#[contractimpl]
impl HatchEvac {
    /// Store an order and its pre-signed auth entry. `id` is chosen by the client
    /// (random) so the entry for `trigger(id)` can be signed before this call.
    pub fn arm(e: Env, id: BytesN<32>, order: Order, auth: Bytes) {
        order.owner.require_auth();
        let key = id.clone();
        if e.storage().persistent().has(&key) {
            panic_with_error!(&e, Error::Exists);
        }
        let now = e.ledger().sequence();
        if order.valid_until <= now
            || order.valid_until > now + e.storage().max_ttl()
            || order.alarms.is_empty()
            || order.min_out.is_empty()
            || order.tip < 0
            || order.min_out.iter().any(|m| m.amount <= 0)
        {
            panic_with_error!(&e, Error::BadOrder);
        }
        let mut order = order;
        order.alarms = fill_baselines(&e, &order.alarms);
        if order.tip > 0 {
            token::Client::new(&e, &order.tip_token).transfer(
                &order.owner,
                &e.current_contract_address(),
                &order.tip,
            );
        }
        let valid_until = order.valid_until;
        let owner = order.owner.clone();
        e.storage().persistent().set(&key, &Entry { order, auth, state: State::Open });
        bump(&e, &key, valid_until);
        Armed { id, owner, valid_until }.publish(&e);
    }

    /// Fire an order. Anyone may call; `keeper` (not signed by the owner) gets the tip.
    pub fn trigger(e: Env, id: BytesN<32>, keeper: Address) {
        let mut entry = load(&e, &id);
        let o = entry.order.clone();
        if entry.state != State::Open {
            panic_with_error!(&e, Error::NotOpen);
        }
        if e.ledger().sequence() > o.valid_until {
            panic_with_error!(&e, Error::Expired);
        }
        // The owner's pre-signed entry covers trigger(id) only, so keeper stays free.
        o.owner.require_auth_for_args(vec![&e, id.clone().into_val(&e)]);

        let hits = eval_all(&e, &o.alarms);
        let fire = if o.any_of { hits.iter().any(|h| h) } else { hits.iter().all(|h| h) };
        if !fire {
            panic_with_error!(&e, Error::AlarmNotMet);
        }

        let before: Vec<i128> = balances(&e, &o.min_out, &o.owner);
        e.invoke_contract::<Val>(&o.target, &o.func, o.args.clone());
        let after: Vec<i128> = balances(&e, &o.min_out, &o.owner);
        for (i, m) in o.min_out.iter().enumerate() {
            let i = i as u32;
            if after.get_unchecked(i) - before.get_unchecked(i) < m.amount {
                panic_with_error!(&e, Error::ShortPaid);
            }
        }

        entry.state = State::Fired;
        e.storage().persistent().set(&id, &entry);
        if o.tip > 0 {
            token::Client::new(&e, &o.tip_token).transfer(&e.current_contract_address(), &keeper, &o.tip);
        }
        Fired { id, keeper }.publish(&e);
    }

    /// Owner withdraws the order; the tip is refunded and the signed entry becomes useless.
    pub fn cancel(e: Env, id: BytesN<32>) {
        let mut entry = load(&e, &id);
        entry.order.owner.require_auth();
        if entry.state != State::Open {
            panic_with_error!(&e, Error::NotOpen);
        }
        entry.state = State::Cancelled;
        e.storage().persistent().set(&id, &entry);
        let o = &entry.order;
        if o.tip > 0 {
            token::Client::new(&e, &o.tip_token).transfer(&e.current_contract_address(), &o.owner, &o.tip);
        }
        Cancelled { id }.publish(&e);
    }

    /// Each alarm's current state, for keepers and the app (read-only).
    pub fn check(e: Env, id: BytesN<32>) -> Vec<bool> {
        eval_all(&e, &load(&e, &id).order.alarms)
    }

    pub fn get(e: Env, id: BytesN<32>) -> Entry {
        load(&e, &id)
    }
}

fn load(e: &Env, id: &BytesN<32>) -> Entry {
    e.storage()
        .persistent()
        .get(id)
        .unwrap_or_else(|| panic_with_error!(e, Error::NotFound))
}

fn bump(e: &Env, id: &BytesN<32>, valid_until: u32) {
    let ttl = valid_until - e.ledger().sequence();
    e.storage().persistent().extend_ttl(id, ttl, ttl);
}

fn balances(e: &Env, mins: &Vec<MinOut>, who: &Address) -> Vec<i128> {
    let mut v = Vec::new(e);
    for m in mins.iter() {
        v.push_back(token::Client::new(e, &m.token).balance(who));
    }
    v
}

fn fill_baselines(e: &Env, alarms: &Vec<Alarm>) -> Vec<Alarm> {
    let mut out = Vec::new(e);
    for a in alarms.iter() {
        out.push_back(match a {
            Alarm::AmmLoss(amm, bps, _) => {
                let snap = amm_snapshot(e, &amm);
                Alarm::AmmLoss(amm, bps, snap)
            }
            other => other,
        });
    }
    out
}

fn eval_all(e: &Env, alarms: &Vec<Alarm>) -> Vec<bool> {
    let mut v = Vec::new(e);
    for a in alarms.iter() {
        v.push_back(eval(e, &a));
    }
    v
}

/// An alarm whose source contract errors counts as false, so one broken source
/// can't block the order's other alarms.
pub(crate) fn eval(e: &Env, a: &Alarm) -> bool {
    match a {
        Alarm::OracleJump(oracle, asset, max_bps) => {
            let Ok(Ok(Some(p))) = OracleClient::new(e, oracle).try_prices(asset, &2) else { return false };
            if p.len() < 2 {
                return false;
            }
            let (a, b) = (p.get_unchecked(0).price, p.get_unchecked(1).price);
            let lo = a.min(b);
            lo > 0 && (a - b).abs() * BPS > lo * (*max_bps as i128)
        }
        Alarm::CodeChanged(contract, expected) => match contract.executable() {
            Some(Executable::Wasm(h)) => h != *expected,
            _ => true, // gone, or no longer a Wasm contract
        },
        Alarm::PoolStatus(pool, min_status) => match PoolClient::new(e, pool).try_get_config() {
            Ok(Ok(c)) => c.status >= *min_status,
            _ => false,
        },
        Alarm::Utilization(pool, asset, max_bps) => {
            let Ok(Ok(r)) = PoolClient::new(e, pool).try_get_reserve(asset) else { return false };
            let r = r.data;
            let supplied = r.b_supply * r.b_rate / SCALAR_12;
            let borrowed = r.d_supply * r.d_rate / SCALAR_12;
            supplied > 0 && borrowed * BPS > supplied * (*max_bps as i128)
        }
        Alarm::AmmLoss(amm, max_bps, base) => amm_loss_bps(e, amm, base) > *max_bps as i128,
        Alarm::RegistryAlarm(registry, protocol) => {
            matches!(RegistryClient::new(e, registry).try_status(protocol), Ok(Ok(s)) if s >= 2)
        }
    }
}

/// [actual token balances held by the AMM..., LP supply]. Actual balances, not the
/// AMM's own records, so an accounting bug can't hide a drain.
fn amm_snapshot(e: &Env, amm: &Address) -> Vec<i128> {
    let c = AmmClient::new(e, amm);
    let mut v = Vec::new(e);
    for t in c.get_tokens().iter() {
        v.push_back(token::Client::new(e, &t).balance(amm));
    }
    v.push_back(c.get_total_supply());
    v
}

/// Loss in value per LP share since `base`, in bps (negative = gain).
/// Weighted-pool value per share is Π(balanceᵢ)^wᵢ / supply; trades and fees never
/// lower it, so a drop means LPs really lost. Computed as Σ wᵢ·ln(ratioᵢ).
pub(crate) fn amm_loss_bps(e: &Env, amm: &Address, base: &Vec<i128>) -> i128 {
    let c = AmmClient::new(e, amm);
    let Ok(Ok(tokens)) = c.try_get_tokens() else { return 0 };
    let n = tokens.len();
    if base.len() != n + 1 {
        return 0;
    }
    let Ok(Ok(s)) = c.try_get_total_supply() else { return 0 };
    let s0 = base.get_unchecked(n);
    if s0 <= 0 || s <= 0 {
        return 0;
    }
    let (mut acc, mut wsum) = (0i128, 0i128);
    for (i, t) in tokens.iter().enumerate() {
        let b0 = base.get_unchecked(i as u32);
        let b = token::Client::new(e, &t).balance(amm);
        if b0 <= 0 {
            return 0;
        }
        if b <= 0 {
            return BPS; // a token fully drained
        }
        let ratio = (b * ONE / b0) * s0 / s; // per-share balance ratio, 1e18
        let Ok(Ok(w)) = c.try_get_normalized_weight(&t) else { return 0 };
        acc += w * ln(ratio) / ONE;
        wsum += w;
    }
    if wsum == 0 {
        return 0;
    }
    let ln_v = acc * ONE / wsum; // ln(new value / old value), 1e18
    // loss = 1 - exp(ln_v) ≈ -ln_v for small moves; use exp for accuracy.
    BPS - exp(ln_v) * BPS / ONE
}

/// Natural log of x (1e18 fixed point), x > 0.
pub(crate) fn ln(mut x: i128) -> i128 {
    let mut k = 0i128;
    while x > 2 * ONE {
        x /= 2;
        k += 1;
    }
    while x < ONE / 2 {
        x *= 2;
        k -= 1;
    }
    // ln(x) = 2·atanh(y), y = (x-1)/(x+1), |y| ≤ 1/3
    let y = (x - ONE) * ONE / (x + ONE);
    let y2 = y * y / ONE;
    let (mut term, mut sum, mut d) = (y, 0i128, 1i128);
    while term != 0 && d < 60 {
        sum += term / d;
        term = term * y2 / ONE;
        d += 2;
    }
    2 * sum + k * LN2
}

/// e^x (1e18 fixed point), for x ≤ ~40.
pub(crate) fn exp(x: i128) -> i128 {
    // e^x = 2^k · e^r, r = x - k·ln2 in [0, ln2)
    let k = x.div_euclid(LN2);
    let r = x - k * LN2;
    let (mut term, mut sum, mut n) = (ONE, ONE, 1i128);
    while term != 0 && n < 40 {
        term = term * r / ONE / n;
        sum += term;
        n += 1;
    }
    if k >= 0 {
        sum << k
    } else {
        sum >> (-k)
    }
}

#[cfg(test)]
mod math_test {
    use super::*;
    #[test]
    fn ln_exp_roundtrip() {
        for x in [ONE / 100, ONE / 3, ONE, 3 * ONE / 2, 7 * ONE, 100 * ONE] {
            let back = exp(ln(x));
            assert!((back - x).abs() * 1_000_000 < x, "x={x} back={back}");
        }
        assert!((ln(2 * ONE) - LN2).abs() < 1_000);
    }
}
