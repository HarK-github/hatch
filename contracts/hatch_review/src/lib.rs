//! hatch_review: the signed log of tier-2 (LLM) pool reviews.
//!
//! A review can only tighten. The verdicts are fixed: fine, watch, stop moves in,
//! warn users. None of them can move money or allow anything; the only on-chain
//! effect is that vaults won't move INTO a pool marked "stop moves in".
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address, BytesN, Env, String,
};

pub const FINE: u32 = 0;
pub const WATCH: u32 = 1;
pub const STOP_MOVES_IN: u32 = 2;
pub const WARN_USERS: u32 = 3;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Review {
    pub verdict: u32,
    pub ledger: u32,
    /// sha256 of the exact inputs the reviewers saw (published off-chain).
    pub inputs: BytesN<32>,
    pub note: String,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Admin,
    Reviewer,
    Latest(Address),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    BadVerdict = 1,
}

#[contractevent(topics = ["hatch", "review"])]
pub struct Reviewed {
    #[topic]
    pub pool: Address,
    pub verdict: u32,
    pub inputs: BytesN<32>,
    pub note: String,
}

#[contract]
pub struct HatchReview;

#[contractimpl]
impl HatchReview {
    pub fn __constructor(e: Env, admin: Address, reviewer: Address) {
        e.storage().instance().set(&Key::Admin, &admin);
        e.storage().instance().set(&Key::Reviewer, &reviewer);
    }

    pub fn set_reviewer(e: Env, reviewer: Address) {
        let admin: Address = e.storage().instance().get(&Key::Admin).unwrap();
        admin.require_auth();
        e.storage().instance().set(&Key::Reviewer, &reviewer);
    }

    pub fn reviewer(e: Env) -> Address {
        e.storage().instance().get(&Key::Reviewer).unwrap()
    }

    pub fn review(e: Env, pool: Address, verdict: u32, inputs: BytesN<32>, note: String) {
        let r: Address = e.storage().instance().get(&Key::Reviewer).unwrap();
        r.require_auth();
        if verdict > WARN_USERS {
            panic_with_error!(&e, Error::BadVerdict);
        }
        let k = Key::Latest(pool.clone());
        e.storage().persistent().set(&k, &Review { verdict, ledger: e.ledger().sequence(), inputs: inputs.clone(), note: note.clone() });
        e.storage().persistent().extend_ttl(&k, 518_400, 518_400);
        e.storage().instance().extend_ttl(518_400, 518_400);
        Reviewed { pool, verdict, inputs, note }.publish(&e);
    }

    pub fn latest(e: Env, pool: Address) -> Option<Review> {
        e.storage().persistent().get(&Key::Latest(pool))
    }

    /// Vaults ask this before moving into `pool`.
    pub fn blocks_moves_in(e: Env, pool: Address) -> bool {
        matches!(Self::latest(e, pool), Some(r) if r.verdict >= STOP_MOVES_IN)
    }
}
