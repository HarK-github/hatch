//! hatch_shield: an OpenZeppelin smart-account policy that guards money a wallet
//! already has in a Blend pool, without moving it into a Hatch vault.
//!
//! The wallet owner adds a rule with no signer, scoped to one pool, with this policy.
//! Then anyone (a watcher) may call `pool.submit(wallet, wallet, wallet, withdrawals)`
//! for that wallet, and the policy allows it only when:
//! - every request is a withdrawal of the guarded asset, paid to the wallet itself, and
//! - the guard is armed: in the last ARMED ledgers someone called `arm` while the pool
//!   showed a public warning sign (status at or above the owner's level, a price jump,
//!   a value-per-share drop, or a code change since install).
//!
//! Why two steps: the wallet's check runs inside the pool's own `submit`, and Soroban
//! doesn't let the policy call back into that pool. So `arm` reads the pool first.
//!
//! Nothing else is ever authorized by that rule, so the worst a watcher can do is
//! bring the owner's own money home.
#![no_std]
use soroban_sdk::{
    auth::Context, contract, contractclient, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address, Bytes,
    BytesN, Env, Executable, String, Symbol, TryFromVal, Vec,
};

// OpenZeppelin stellar-accounts 0.8 types, field for field (they travel as contract values)
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Signer {
    Delegated(Address),
    External(Address, Bytes),
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ContextRuleType {
    Default,
    CallContract(Address),
    CreateContract(BytesN<32>),
    CreateContractExternalRef(Address, String),
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ContextRule {
    pub id: u32,
    pub context_type: ContextRuleType,
    pub name: String,
    pub signers: Vec<Signer>,
    pub signer_ids: Vec<u32>,
    pub policies: Vec<Address>,
    pub policy_ids: Vec<u32>,
    pub valid_until: Option<u32>,
}

// Blend V2
#[contracttype]
#[derive(Clone, Debug)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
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

#[contractclient(name = "PoolClient")]
pub trait Pool {
    fn get_config(env: Env) -> PoolConfig;
}

#[contractclient(name = "MemoryClient")]
pub trait Memory {
    fn features(env: Env, pool: Address, asset: Address) -> Option<Vec<i64>>;
    fn live_features(env: Env, pool: Address, asset: Address) -> Option<Vec<i64>>;
}

/// What the owner sets when adding the rule.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Params {
    pub pool: Address,
    pub asset: Address,
    /// Exit when the pool's status is at least this (Blend: 2-3 on ice, 4-5 frozen).
    pub exit_status: u32,
    /// Exit when any reserve's price moved this much between snapshots (bps).
    pub price_jump_bps: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Guard {
    pub params: Params,
    /// The pool's code when the guard was installed.
    pub pinned: Option<BytesN<32>>,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Memory,
    Guard(Address, u32),
    Count,
    At(u32),
    Armed(Address, u32),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    BadParams = 1,
    NotInstalled = 2,
    NotAllowed = 3,
    NoReason = 4,
}

#[contractevent(topics = ["hatch", "shielded"])]
pub struct Shielded {
    #[topic]
    pub wallet: Address,
    pub rule: u32,
    pub pool: Address,
    pub asset: Address,
}

const TTL: u32 = 17_280 * 60;
/// How long an arm lasts: ~5 minutes, long enough for the exit to land.
pub const ARMED: u32 = 60;
const F_PRICE_MOVE: u32 = 1;
const F_BRATE: u32 = 7;

#[contract]
pub struct HatchShield;

#[contractimpl]
impl HatchShield {
    pub fn __constructor(e: Env, memory: Address) {
        e.storage().instance().set(&Key::Memory, &memory);
    }

    // ---- the OpenZeppelin Policy interface ----

    pub fn install(e: Env, install_params: Params, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let p = install_params;
        if context_rule.context_type != ContextRuleType::CallContract(p.pool.clone()) || p.price_jump_bps == 0 || p.exit_status == 0 {
            panic_with_error!(&e, Error::BadParams);
        }
        let k = Key::Guard(smart_account.clone(), context_rule.id);
        let fresh = !e.storage().persistent().has(&k);
        let g = Guard { pinned: code_hash(&p.pool), params: p.clone() };
        e.storage().persistent().set(&k, &g);
        e.storage().persistent().extend_ttl(&k, TTL, TTL);
        if fresh {
            // shortcut: list entries are extended only here; re-extend past ~60 days unused
            let s = e.storage().instance();
            let n: u32 = s.get(&Key::Count).unwrap_or(0);
            e.storage().persistent().set(&Key::At(n), &(smart_account.clone(), context_rule.id));
            e.storage().persistent().extend_ttl(&Key::At(n), TTL, TTL);
            s.set(&Key::Count, &(n + 1));
            s.extend_ttl(TTL, TTL);
        }
        Shielded { wallet: smart_account, rule: context_rule.id, pool: p.pool, asset: p.asset }.publish(&e);
    }

    pub fn uninstall(e: Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        e.storage().persistent().remove(&Key::Guard(smart_account, context_rule.id));
    }

    pub fn enforce(e: Env, context: Context, authenticated_signers: Vec<Signer>, context_rule: ContextRule, smart_account: Address) {
        let _ = authenticated_signers; // no signer needed: the warning sign is the authorization
        smart_account.require_auth();
        let g = guard_of(&e, &smart_account, context_rule.id);
        let Context::Contract(c) = context else { panic_with_error!(&e, Error::NotAllowed) };
        if c.contract != g.params.pool || c.fn_name != Symbol::new(&e, "submit") || c.args.len() != 4 {
            panic_with_error!(&e, Error::NotAllowed);
        }
        for i in 0..3 {
            match Address::try_from_val(&e, &c.args.get_unchecked(i)) {
                Ok(a) if a == smart_account => {}
                _ => panic_with_error!(&e, Error::NotAllowed),
            }
        }
        let Ok(reqs) = Vec::<Request>::try_from_val(&e, &c.args.get_unchecked(3)) else { panic_with_error!(&e, Error::NotAllowed) };
        // 1 = withdraw, 3 = withdraw collateral; nothing that borrows, supplies or pays a third party
        if reqs.is_empty() || reqs.iter().any(|r| !(r.request_type == 1 || r.request_type == 3) || r.address != g.params.asset) {
            panic_with_error!(&e, Error::NotAllowed);
        }
        let armed: u32 = e.storage().temporary().get(&Key::Armed(smart_account, context_rule.id)).unwrap_or(0);
        if e.ledger().sequence() > armed {
            panic_with_error!(&e, Error::NoReason);
        }
    }

    // ---- for watchers and the app ----

    /// Anyone may call. If the guarded pool shows a warning sign now, withdrawals back to
    /// the wallet are allowed for the next ARMED ledgers. Returns the sign.
    pub fn arm(e: Env, wallet: Address, rule: u32) -> u32 {
        let Some(r) = reason(&e, &guard_of(&e, &wallet, rule)) else { panic_with_error!(&e, Error::NoReason) };
        let k = Key::Armed(wallet, rule);
        let until = e.ledger().sequence() + ARMED;
        e.storage().temporary().set(&k, &until);
        e.storage().temporary().extend_ttl(&k, ARMED, ARMED);
        r
    }

    pub fn guard(e: Env, wallet: Address, rule: u32) -> Option<Guard> {
        e.storage().persistent().get(&Key::Guard(wallet, rule))
    }

    /// The public warning sign the guarded pool shows right now, if any
    /// (1 status, 2 price jump, 3 value drop, 4 code changed, as in hatch_vault).
    pub fn warning(e: Env, wallet: Address, rule: u32) -> Option<u32> {
        reason(&e, &guard_of(&e, &wallet, rule))
    }

    pub fn count(e: Env) -> u32 {
        e.storage().instance().get(&Key::Count).unwrap_or(0)
    }

    pub fn guards(e: Env, start: u32, limit: u32) -> Vec<(Address, u32)> {
        let end = start.saturating_add(limit).min(Self::count(e.clone()));
        let mut out = Vec::new(&e);
        for k in start..end {
            if let Some(v) = e.storage().persistent().get(&Key::At(k)) {
                out.push_back(v);
            }
        }
        out
    }
}

fn guard_of(e: &Env, wallet: &Address, rule: u32) -> Guard {
    match e.storage().persistent().get(&Key::Guard(wallet.clone(), rule)) {
        Some(g) => g,
        None => panic_with_error!(e, Error::NotInstalled),
    }
}

fn code_hash(c: &Address) -> Option<BytesN<32>> {
    match c.executable() {
        Some(Executable::Wasm(h)) => Some(h),
        _ => None,
    }
}

fn reason(e: &Env, g: &Guard) -> Option<u32> {
    let p = &g.params;
    if let Ok(Ok(c)) = PoolClient::new(e, &p.pool).try_get_config() {
        if c.status >= p.exit_status {
            return Some(1);
        }
    }
    if code_hash(&p.pool) != g.pinned {
        return Some(4);
    }
    let memory: Address = e.storage().instance().get(&Key::Memory).unwrap();
    let m = MemoryClient::new(e, &memory);
    for f in [m.try_features(&p.pool, &p.asset), m.try_live_features(&p.pool, &p.asset)].into_iter().flatten().flatten().flatten() {
        if f.get_unchecked(F_PRICE_MOVE) >= p.price_jump_bps as i64 {
            return Some(2);
        }
        if f.get_unchecked(F_BRATE) < 0 {
            return Some(3);
        }
    }
    None
}
