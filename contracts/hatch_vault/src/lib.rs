//! hatch_vault: one user's Autopilot vault.
//!
//! The vault holds the owner's position in one lending pool at a time. Only the
//! owner can deposit, withdraw, change the rules or close. Anyone (a watcher bot)
//! may call `rebalance` or `exit`, and earns the owner's fixed tip, but only when
//! the contract itself confirms the rule is met:
//!
//! - `rebalance(to)`: `to` is on the owner's list, paid at least `min_gain_bps`
//!   a year more than the current pool over the last `min_hold` ledgers (realized
//!   value-per-share growth from hatch_memory), never lost value in that window,
//!   isn't blocked by a tier-2 review, isn't showing a warning sign, and the move
//!   limits allow it. The new position must be worth what left the old one.
//! - `exit(proof?)`: a tier-0 warning sign on the current pool (status, price
//!   jump, value-per-share drop, code change), or, if the owner allowed it, a valid
//!   zero-knowledge alarm proof from the model. Money only ever goes to the owner.
//!   If the pool lacks cash for all of it, the exit takes what's available and
//!   stays open ("exiting") so watchers can finish it later without a new reason.
#![no_std]
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token, vec, Address,
    BytesN, Env, Executable, IntoVal, Symbol, Vec,
};

mod ext;
use ext::{MemoryClient, OracleClient, PoolClient, Proof, Request, ReviewClient, ZkClient};

pub const LEDGERS_PER_YEAR: i128 = 6_307_200; // 5 s ledgers
const BPS: i128 = 10_000;
const SCALAR_12: i128 = 1_000_000_000_000;
const WEEK: u32 = 120_960;
const TTL: u32 = 17_280 * 60;
/// Rule limits, so no rule set can be used to drain the vault through tips.
const MAX_TIP: i128 = 10_000_000; // 1 XLM (7 decimals)
const MIN_COOLDOWN: u32 = 60;
const MAX_MOVES_WEEK: u32 = 7;
/// A move must be expected to earn at least twice its tip over this many ledgers (30 days).
const PROFIT_WINDOW: i128 = 518_400;

// feature indices (hatch_model)
const F_PRICE_MOVE: u32 = 1;
const F_BRATE: u32 = 7;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rules {
    /// Pools the vault may use (Blend V2 pools with a reserve for the vault asset).
    pub pools: Vec<Address>,
    /// A move needs the new pool to have paid this much more per year (bps).
    pub min_gain_bps: u32,
    /// ...measured over at least this many ledgers.
    pub min_hold: u32,
    pub max_moves_week: u32,
    /// Ledgers to wait after a move before the next.
    pub cooldown: u32,
    /// Paid to the watcher per rebalance/exit, in the vault asset.
    pub tip: i128,
    /// Exit when any reserve's price moved this much between snapshots (bps).
    pub price_jump_bps: u32,
    /// Exit when the pool's status is at least this (Blend: 2-3 on ice, 4-5 frozen).
    pub exit_status: u32,
    /// Let a proven model alarm trigger an exit.
    pub ai_exit: bool,
    /// Only accept alarms from this model (None: the verifier's current model).
    pub model_pin: Option<BytesN<32>>,
    /// For a dollar coin: exit when the pool's price for the vault asset is this far from $1 (bps, 0 = off).
    /// A low price lets borrowers take more of it against the same collateral.
    pub peg_bps: u32,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Phase {
    Idle = 0,
    Active = 1,
    Exiting = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Info {
    pub owner: Address,
    pub asset: Address,
    pub rules: Rules,
    pub phase: Phase,
    pub pool: Option<Address>,
    /// Code hash of `pool` when the vault entered it.
    pub pinned: Option<BytesN<32>>,
    pub entered: u32,
    pub last_move: u32,
    /// Ledgers of moves in the last week.
    pub moves: Vec<u32>,
    pub memory: Address,
    pub zk: Address,
    pub review: Address,
    /// Position value when the current exit began; the whole exit pays at most one tip.
    pub exit_start: i128,
    /// The current exit began on a model alarm or the owner's request: it pays no tip.
    pub exit_no_tip: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AlarmProof {
    pub model: BytesN<32>,
    /// ledgers of the two stored snapshots the features come from (hatch_memory::pair)
    pub from: u32,
    pub to: u32,
    pub features: Vec<i64>,
    pub proof: Proof,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Reason {
    PoolStatus = 1,
    PriceJump = 2,
    ValueDrop = 3,
    CodeChanged = 4,
    ModelAlarm = 5,
    Continuing = 6,
    OwnerRequest = 7,
    OffPeg = 8,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    BadRules = 1,
    NoPosition = 2,
    NotAllowedPool = 3,
    SamePool = 4,
    Cooldown = 5,
    WeeklyLimit = 6,
    NoHistory = 7,
    NotBetter = 8,
    DestinationUnsafe = 9,
    NoReason = 10,
    BadProof = 11,
    ShortChanged = 12,
    Busy = 13,
    /// The move would not earn back twice its tip within 30 days.
    TooSmall = 14,
}

#[contractevent(topics = ["hatch", "moved"])]
pub struct Moved {
    pub from: Address,
    pub to: Address,
    pub amount: i128,
    pub gain_bps: i128,
    pub keeper: Address,
}

#[contractevent(topics = ["hatch", "exited"])]
pub struct Exited {
    pub pool: Address,
    pub reason: u32,
    pub amount: i128,
    pub remaining: i128,
    pub keeper: Address,
}

#[contractevent(topics = ["hatch", "deposited"])]
pub struct Deposited {
    pub pool: Address,
    pub amount: i128,
}

#[contractevent(topics = ["hatch", "withdrawn"])]
pub struct Withdrawn {
    pub amount: i128,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Info,
}

#[contract]
pub struct HatchVault;

#[contractimpl]
impl HatchVault {
    pub fn __constructor(e: Env, owner: Address, asset: Address, rules: Rules, memory: Address, zk: Address, review: Address) {
        check_rules(&e, &rules);
        let info = Info {
            owner,
            asset,
            rules,
            phase: Phase::Idle,
            pool: None,
            pinned: None,
            entered: 0,
            last_move: 0,
            moves: Vec::new(&e),
            memory,
            zk,
            review,
            exit_start: 0,
            exit_no_tip: false,
        };
        save(&e, &info);
    }

    pub fn info(e: Env) -> Info {
        load(&e)
    }

    /// The position's current value in the vault asset.
    pub fn value(e: Env) -> i128 {
        let i = load(&e);
        match &i.pool {
            Some(p) => position(&e, p, &i.asset),
            None => 0,
        }
    }

    /// Owner adds money. With no current pool, `pool` (on the list) is entered.
    pub fn deposit(e: Env, amount: i128, pool: Option<Address>) {
        let mut i = load(&e);
        i.owner.require_auth();
        if amount <= 0 {
            panic_with_error!(&e, Error::BadRules);
        }
        if i.phase == Phase::Exiting {
            panic_with_error!(&e, Error::Busy);
        }
        let target = match (&i.pool, pool) {
            (Some(p), _) => p.clone(),
            (None, Some(p)) => {
                if !i.rules.pools.contains(&p) {
                    panic_with_error!(&e, Error::NotAllowedPool);
                }
                p
            }
            (None, None) => i.rules.pools.get_unchecked(0),
        };
        token::Client::new(&e, &i.asset).transfer(&i.owner, &e.current_contract_address(), &amount);
        supply(&e, &target, &i.asset, amount);
        if i.pool.is_none() {
            i.pinned = code_hash(&target);
            i.entered = e.ledger().sequence();
        }
        i.pool = Some(target.clone());
        i.phase = Phase::Active;
        save(&e, &i);
        MemoryClient::new(&e, &i.memory).poke(&target);
        Deposited { pool: target, amount }.publish(&e);
    }

    /// Owner takes money out (i128::MAX = everything). Works in any phase. If the
    /// pool is short of cash it takes what's free instead of failing.
    pub fn withdraw(e: Env, amount: i128) -> i128 {
        let mut i = load(&e);
        i.owner.require_auth();
        let Some(p) = i.pool.clone() else { panic_with_error!(&e, Error::NoPosition) };
        let free = cash(&e, &p, &i.asset);
        let amount = if amount.min(position(&e, &p, &i.asset)) > free { free } else { amount };
        if amount <= 0 {
            panic_with_error!(&e, Error::NoPosition);
        }
        let got = withdraw_to(&e, &p, &i.asset, amount, &i.owner);
        if position(&e, &p, &i.asset) <= 0 {
            i.pool = None;
            i.pinned = None;
            i.phase = Phase::Idle;
            i.exit_start = 0;
            i.exit_no_tip = false;
        }
        save(&e, &i);
        Withdrawn { amount: got }.publish(&e);
        got
    }

    pub fn set_rules(e: Env, rules: Rules) {
        let mut i = load(&e);
        i.owner.require_auth();
        check_rules(&e, &rules);
        i.rules = rules;
        save(&e, &i);
    }

    /// Move everything to `to` if the rules allow it. Anyone may call.
    pub fn rebalance(e: Env, keeper: Address, to: Address) -> i128 {
        let mut i = load(&e);
        let Some(from) = i.pool.clone() else { panic_with_error!(&e, Error::NoPosition) };
        if i.phase != Phase::Active {
            panic_with_error!(&e, Error::Busy);
        }
        if !i.rules.pools.contains(&to) {
            panic_with_error!(&e, Error::NotAllowedPool);
        }
        if to == from {
            panic_with_error!(&e, Error::SamePool);
        }
        let now = e.ledger().sequence();
        if i.last_move != 0 && now < i.last_move + i.rules.cooldown {
            panic_with_error!(&e, Error::Cooldown);
        }
        let mut recent = Vec::new(&e);
        for m in i.moves.iter() {
            if m + WEEK > now {
                recent.push_back(m);
            }
        }
        if recent.len() >= i.rules.max_moves_week {
            panic_with_error!(&e, Error::WeeklyLimit);
        }
        let gain = gain_bps(&e, &i, &from, &to);
        if gain < i.rules.min_gain_bps as i128 {
            panic_with_error!(&e, Error::NotBetter);
        }
        if !destination_safe(&e, &i, &to) {
            panic_with_error!(&e, Error::DestinationUnsafe);
        }

        // tips must not eat the deposit: the move has to pay for itself
        let size = position(&e, &from, &i.asset);
        if size * gain * PROFIT_WINDOW / (BPS * LEDGERS_PER_YEAR) < 2 * i.rules.tip {
            panic_with_error!(&e, Error::TooSmall);
        }

        let me = e.current_contract_address();
        let out = withdraw_to(&e, &from, &i.asset, i128::MAX, &me);
        if out <= i.rules.tip {
            panic_with_error!(&e, Error::NoPosition);
        }
        if i.rules.tip > 0 {
            token::Client::new(&e, &i.asset).transfer(&me, &keeper, &i.rules.tip);
        }
        let put = out - i.rules.tip;
        supply(&e, &to, &i.asset, put);
        // the new position must be worth what went in (1 stroop rounding)
        if position(&e, &to, &i.asset) < put - 1 {
            panic_with_error!(&e, Error::ShortChanged);
        }
        recent.push_back(now);
        i.moves = recent;
        i.last_move = now;
        i.pool = Some(to.clone());
        i.pinned = code_hash(&to);
        i.entered = now;
        save(&e, &i);
        let mem = MemoryClient::new(&e, &i.memory);
        mem.poke(&from);
        mem.poke(&to);
        Moved { from, to, amount: put, gain_bps: gain, keeper }.publish(&e);
        put
    }

    /// Get the owner out of the current pool. Anyone may call with a reason the
    /// contract can confirm. Returns the amount sent to the owner.
    pub fn exit(e: Env, keeper: Address, alarm: Option<AlarmProof>) -> i128 {
        let i = load(&e);
        let Some(pool) = i.pool.clone() else { panic_with_error!(&e, Error::NoPosition) };
        let reason = if i.phase == Phase::Exiting {
            Reason::Continuing
        } else if let Some(r) = public_reason(&e, &i, &pool) {
            r
        } else if let Some(a) = alarm {
            check_alarm(&e, &i, &pool, &a);
            Reason::ModelAlarm
        } else {
            panic_with_error!(&e, Error::NoReason)
        };
        do_exit(&e, i, pool, reason, keeper)
    }

    /// The owner starts an exit with no reason needed. Watchers finish it if the pool
    /// is short of cash; this exit pays them no tip.
    pub fn exit_now(e: Env) -> i128 {
        let i = load(&e);
        i.owner.require_auth();
        let Some(pool) = i.pool.clone() else { panic_with_error!(&e, Error::NoPosition) };
        let owner = i.owner.clone();
        let reason = if i.phase == Phase::Exiting { Reason::Continuing } else { Reason::OwnerRequest };
        do_exit(&e, i, pool, reason, owner)
    }

    /// Which public warning sign (if any) the current pool shows right now.
    pub fn warning(e: Env) -> Option<u32> {
        let i = load(&e);
        let pool = i.pool.clone()?;
        public_reason(&e, &i, &pool).map(|r| r as u32)
    }

    /// The yearly gain (bps) a move to `to` would have, or an error code.
    pub fn quote(e: Env, to: Address) -> i128 {
        let i = load(&e);
        let Some(from) = i.pool.clone() else { return 0 };
        gain_bps(&e, &i, &from, &to)
    }
}

fn do_exit(e: &Env, mut i: Info, pool: Address, reason: Reason, keeper: Address) -> i128 {
    let me = e.current_contract_address();
    let pos = position(e, &pool, &i.asset);
    if reason != Reason::Continuing {
        i.exit_start = pos;
        i.exit_no_tip = matches!(reason, Reason::ModelAlarm | Reason::OwnerRequest);
    }
    let want = pos.min(cash(e, &pool, &i.asset));
    if want <= 0 {
        panic_with_error!(e, Error::NoPosition);
    }
    let got = withdraw_to(e, &pool, &i.asset, want, &me);
    // the whole exit pays at most one tip (shared across its steps), never over 1% of a step,
    // and none when a model alarm or the owner started it
    let share = if i.exit_start > 0 { i.rules.tip * got / i.exit_start } else { 0 };
    let tip = if i.exit_no_tip { 0 } else { share.min(got / 100).min(i.rules.tip) };
    if tip > 0 {
        token::Client::new(e, &i.asset).transfer(&me, &keeper, &tip);
    }
    token::Client::new(e, &i.asset).transfer(&me, &i.owner, &(got - tip));
    let remaining = position(e, &pool, &i.asset);
    if remaining > 0 {
        i.phase = Phase::Exiting;
    } else {
        i.phase = Phase::Idle;
        i.pool = None;
        i.pinned = None;
        i.exit_start = 0;
        i.exit_no_tip = false;
    }
    save(e, &i);
    MemoryClient::new(e, &i.memory).poke(&pool);
    Exited { pool, reason: reason as u32, amount: got - tip, remaining, keeper }.publish(e);
    got - tip
}

fn check_rules(e: &Env, r: &Rules) {
    if r.pools.is_empty()
        || r.max_moves_week == 0
        || r.max_moves_week > MAX_MOVES_WEEK
        || r.tip < 0
        || r.tip > MAX_TIP
        || r.cooldown < MIN_COOLDOWN
        || r.min_hold == 0
        || r.price_jump_bps == 0
        || r.peg_bps > 5_000
    {
        panic_with_error!(e, Error::BadRules);
    }
}

fn load(e: &Env) -> Info {
    e.storage().instance().get(&Key::Info).unwrap()
}

fn save(e: &Env, i: &Info) {
    e.storage().instance().set(&Key::Info, i);
    e.storage().instance().extend_ttl(TTL, TTL);
}

fn code_hash(c: &Address) -> Option<BytesN<32>> {
    match c.executable() {
        Some(Executable::Wasm(h)) => Some(h),
        _ => None,
    }
}

fn reserve_index(e: &Env, pool: &Address, asset: &Address) -> (u32, i128) {
    let r = PoolClient::new(e, pool).get_reserve(asset);
    (r.config.index, r.data.b_rate)
}

/// The vault's supply position in `pool`, in the asset.
fn position(e: &Env, pool: &Address, asset: &Address) -> i128 {
    let (idx, b_rate) = reserve_index(e, pool, asset);
    let pos = PoolClient::new(e, pool).get_positions(&e.current_contract_address());
    pos.supply.get(idx).unwrap_or(0) * b_rate / SCALAR_12
}

/// Tokens the pool can pay out right now for `asset`.
fn cash(e: &Env, pool: &Address, asset: &Address) -> i128 {
    let r = PoolClient::new(e, pool).get_reserve(asset).data;
    let c = r.b_supply * r.b_rate / SCALAR_12 - r.d_supply * r.d_rate / SCALAR_12;
    c * 9_999 / 10_000 // margin for rounding
}

fn supply(e: &Env, pool: &Address, asset: &Address, amount: i128) {
    let me = e.current_contract_address();
    // the pool pulls the tokens from the vault: authorize exactly that transfer
    e.authorize_as_current_contract(vec![
        e,
        InvokerContractAuthEntry::Contract(SubContractInvocation {
            context: ContractContext {
                contract: asset.clone(),
                fn_name: Symbol::new(e, "transfer"),
                args: (me.clone(), pool.clone(), amount).into_val(e),
            },
            sub_invocations: Vec::new(e),
        }),
    ]);
    let reqs = vec![e, Request { request_type: 0, address: asset.clone(), amount }];
    PoolClient::new(e, pool).submit(&me, &me, &me, &reqs);
}

/// Withdraw up to `amount` to `to`; returns what `to` received.
fn withdraw_to(e: &Env, pool: &Address, asset: &Address, amount: i128, to: &Address) -> i128 {
    let me = e.current_contract_address();
    let t = token::Client::new(e, asset);
    let before = t.balance(to);
    let reqs = vec![e, Request { request_type: 1, address: asset.clone(), amount }];
    PoolClient::new(e, pool).submit(&me, &me, to, &reqs);
    t.balance(to) - before
}

/// Realized yearly growth difference `to` − `from` over `min_hold` (bps).
fn gain_bps(e: &Env, i: &Info, from: &Address, to: &Address) -> i128 {
    let mem = MemoryClient::new(e, &i.memory);
    let (Some(a), Some(b)) = (
        mem.growth(from, &i.asset, &i.rules.min_hold),
        mem.growth(to, &i.asset, &i.rules.min_hold),
    ) else {
        panic_with_error!(e, Error::NoHistory)
    };
    if b.dropped || b.b_rate_end <= b.b_rate_start {
        panic_with_error!(e, Error::DestinationUnsafe);
    }
    yearly_bps(&b) - yearly_bps(&a)
}

fn yearly_bps(g: &ext::Growth) -> i128 {
    let span = (g.to_ledger - g.from_ledger) as i128;
    if span <= 0 || g.b_rate_start <= 0 {
        return 0;
    }
    // (end/start − 1) per ledger × ledgers per year, in bps
    (g.b_rate_end - g.b_rate_start) * BPS * LEDGERS_PER_YEAR / g.b_rate_start / span
}

fn destination_safe(e: &Env, i: &Info, to: &Address) -> bool {
    if ReviewClient::new(e, &i.review).blocks_moves_in(to) {
        return false;
    }
    let st = match PoolClient::new(e, to).try_get_config() {
        Ok(Ok(c)) => c.status,
        _ => return false,
    };
    if st >= i.rules.exit_status.min(2) {
        return false;
    }
    match MemoryClient::new(e, &i.memory).features(to, &i.asset) {
        Some(f) => f.get_unchecked(F_PRICE_MOVE) < i.rules.price_jump_bps as i64 && f.get_unchecked(F_BRATE) >= 0,
        None => true, // no recent pair of snapshots: growth history already vetted it
    }
}

fn public_reason(e: &Env, i: &Info, pool: &Address) -> Option<Reason> {
    if let Ok(Ok(c)) = PoolClient::new(e, pool).try_get_config() {
        if c.status >= i.rules.exit_status {
            return Some(Reason::PoolStatus);
        }
        if i.rules.peg_bps > 0 && off_peg(e, &c.oracle, &i.asset, i.rules.peg_bps) {
            return Some(Reason::OffPeg);
        }
    }
    if code_hash(pool) != i.pinned {
        return Some(Reason::CodeChanged);
    }
    // the last stored pair, and the last stored snapshot against the pool right now
    let m = MemoryClient::new(e, &i.memory);
    for f in [m.features(pool, &i.asset), m.live_features(pool, &i.asset)].into_iter().flatten() {
        if f.get_unchecked(F_PRICE_MOVE) >= i.rules.price_jump_bps as i64 {
            return Some(Reason::PriceJump);
        }
        if f.get_unchecked(F_BRATE) < 0 {
            return Some(Reason::ValueDrop);
        }
    }
    None
}

/// The oracle's price for `asset` is at least `bps` away from $1. A failing oracle reads as false.
fn off_peg(e: &Env, oracle: &Address, asset: &Address, bps: u32) -> bool {
    let o = OracleClient::new(e, oracle);
    let (Ok(Ok(Some(p))), Ok(Ok(d))) = (o.try_lastprice(&ext::Asset::Stellar(asset.clone())), o.try_decimals()) else {
        return false;
    };
    let one = 10i128.pow(d.min(18));
    (p.price - one).abs() * BPS >= bps as i128 * one
}

fn check_alarm(e: &Env, i: &Info, pool: &Address, a: &AlarmProof) {
    if !i.rules.ai_exit {
        panic_with_error!(e, Error::BadProof);
    }
    let zk = ZkClient::new(e, &i.zk);
    let allowed = match &i.rules.model_pin {
        Some(pin) => *pin == a.model,
        None => zk.current() == Some(a.model.clone()),
    };
    if !allowed {
        panic_with_error!(e, Error::BadProof);
    }
    // the features must be exactly what the contract computes from on-chain history
    let Some(f) = MemoryClient::new(e, &i.memory).pair(pool, &i.asset, &a.from, &a.to) else {
        panic_with_error!(e, Error::NoHistory)
    };
    if f != a.features || !zk.verify(&a.model, &a.features, &a.proof) {
        panic_with_error!(e, Error::BadProof);
    }
}
