//! hatch_zk: Groth16 (BN254) verifier for Hatch's alarm proofs.
//!
//! Each model is a verifying key; its fingerprint `model_hash` = sha256 of the key's
//! bytes. A proof says "the model behind this key, run on these public features,
//! scored at or above its alarm threshold". New models go live only after a delay,
//! so users can see a change coming. Old models stay verifiable (orders may pin one).
#![no_std]
use hatch_model::{FEATURE_LIMIT, FEATURE_OFFSET, N_FEATURES};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine},
    Address, Bytes, BytesN, Env, Vec, U256,
};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Vk {
    pub alpha: BytesN<64>,
    pub beta: BytesN<128>,
    pub gamma: BytesN<128>,
    pub delta: BytesN<128>,
    pub ic: Vec<BytesN<64>>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    Admin,
    Delay,
    Current,
    Pending,
    Model(BytesN<32>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Pending {
    pub hash: BytesN<32>,
    pub live_at: u32,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    BadKey = 1,
    NothingPending = 2,
    TooEarly = 3,
    UnknownModel = 4,
}

#[contractevent(topics = ["hatch_zk", "proposed"])]
pub struct Proposed {
    #[topic]
    pub hash: BytesN<32>,
    pub live_at: u32,
}

#[contractevent(topics = ["hatch_zk", "live"])]
pub struct Live {
    #[topic]
    pub hash: BytesN<32>,
}

const DAY: u32 = 17_280;

#[contract]
pub struct HatchZk;

#[contractimpl]
impl HatchZk {
    /// `delay`: ledgers between proposing a model and it going live.
    pub fn __constructor(e: Env, admin: Address, delay: u32) {
        e.storage().instance().set(&Key::Admin, &admin);
        e.storage().instance().set(&Key::Delay, &delay);
    }

    /// Admin proposes a new model. It goes live `delay` ledgers later via `activate`.
    pub fn propose(e: Env, vk: Vk) -> BytesN<32> {
        let admin: Address = e.storage().instance().get(&Key::Admin).unwrap();
        admin.require_auth();
        if vk.ic.len() != N_FEATURES as u32 + 1 {
            panic_with_error!(&e, Error::BadKey);
        }
        let hash = model_hash(&e, &vk);
        e.storage().persistent().set(&Key::Model(hash.clone()), &vk);
        e.storage().persistent().extend_ttl(&Key::Model(hash.clone()), 100 * DAY, 120 * DAY);
        let delay: u32 = e.storage().instance().get(&Key::Delay).unwrap();
        let live_at = e.ledger().sequence() + delay;
        e.storage().instance().set(&Key::Pending, &Pending { hash: hash.clone(), live_at });
        Proposed { hash: hash.clone(), live_at }.publish(&e);
        hash
    }

    /// Anyone: make the pending model current once its delay has passed.
    pub fn activate(e: Env) -> BytesN<32> {
        let p: Pending = e
            .storage()
            .instance()
            .get(&Key::Pending)
            .unwrap_or_else(|| panic_with_error!(&e, Error::NothingPending));
        if e.ledger().sequence() < p.live_at {
            panic_with_error!(&e, Error::TooEarly);
        }
        e.storage().instance().remove(&Key::Pending);
        e.storage().instance().set(&Key::Current, &p.hash);
        e.storage().instance().extend_ttl(100 * DAY, 120 * DAY);
        Live { hash: p.hash.clone() }.publish(&e);
        p.hash
    }

    pub fn current(e: Env) -> Option<BytesN<32>> {
        e.storage().instance().get(&Key::Current)
    }

    pub fn pending(e: Env) -> Option<Pending> {
        e.storage().instance().get(&Key::Pending)
    }

    pub fn vk(e: Env, hash: BytesN<32>) -> Option<Vk> {
        e.storage().persistent().get(&Key::Model(hash))
    }

    /// True iff `proof` shows model `hash` alarms on `features`. Unknown models,
    /// out-of-range features and wrong proofs are `false`. Bytes that are not a curve
    /// point at all make the host trap, so the call reverts (no money moves either way).
    pub fn verify(e: Env, hash: BytesN<32>, features: Vec<i64>, proof: Proof) -> bool {
        let Some(vk) = e.storage().persistent().get::<_, Vk>(&Key::Model(hash)) else { return false };
        if features.len() != N_FEATURES as u32 || vk.ic.len() != features.len() + 1 {
            return false;
        }
        if features.iter().any(|x| x > FEATURE_LIMIT || x < -FEATURE_LIMIT) {
            return false;
        }
        let bn = e.crypto().bn254();
        let a = Bn254G1Affine::from_bytes(proof.a);
        let c = Bn254G1Affine::from_bytes(proof.c);
        let b = Bn254G2Affine::from_bytes(proof.b);
        if !bn.g1_is_on_curve(&a) || !bn.g1_is_on_curve(&c) {
            return false;
        }
        // L = ic₀ + Σ xᵢ·icᵢ₊₁
        let mut pts = Vec::new(&e);
        let mut scalars = Vec::new(&e);
        for (i, x) in features.iter().enumerate() {
            pts.push_back(Bn254G1Affine::from_bytes(vk.ic.get_unchecked(i as u32 + 1)));
            scalars.push_back(Bn254Fr::from_u256(U256::from_u128(&e, (x + FEATURE_OFFSET) as u128)));
        }
        let l = bn.g1_add(&Bn254G1Affine::from_bytes(vk.ic.get_unchecked(0)), &bn.g1_msm(pts, scalars));
        // e(-A,B)·e(α,β)·e(L,γ)·e(C,δ) = 1
        let g1s = soroban_sdk::vec![&e, -a, Bn254G1Affine::from_bytes(vk.alpha), l, c];
        let g2s = soroban_sdk::vec![
            &e,
            b,
            Bn254G2Affine::from_bytes(vk.beta),
            Bn254G2Affine::from_bytes(vk.gamma),
            Bn254G2Affine::from_bytes(vk.delta)
        ];
        bn.pairing_check(g1s, g2s)
    }
}

fn model_hash(e: &Env, vk: &Vk) -> BytesN<32> {
    let mut b = Bytes::new(e);
    b.append(&vk.alpha.clone().into());
    b.append(&vk.beta.clone().into());
    b.append(&vk.gamma.clone().into());
    b.append(&vk.delta.clone().into());
    for p in vk.ic.iter() {
        b.append(&p.into());
    }
    e.crypto().sha256(&b).into()
}
