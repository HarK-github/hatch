//! hatch_factory: creates Autopilot vaults (one per owner and asset) and lists
//! them so watchers can find every vault. The vault code is fixed at deploy time.
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address, Bytes, BytesN, ContractExecutable, Env, IntoVal, Val,
    Vec,
};

#[contracttype]
#[derive(Clone)]
enum Key {
    Wasm,
    Memory,
    Zk,
    Review,
    /// Number of vaults; each vault's address is stored on its own key so creating
    /// one never rewrites (or outgrows) a single growing list.
    Count,
    At(u32),
    Of(Address, Address),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    Exists = 1,
}

#[contractevent(topics = ["hatch", "vault"])]
pub struct Created {
    #[topic]
    pub owner: Address,
    pub vault: Address,
    pub asset: Address,
}

const TTL: u32 = 17_280 * 60;

#[contract]
pub struct HatchFactory;

#[contractimpl]
impl HatchFactory {
    pub fn __constructor(e: Env, vault_wasm: BytesN<32>, memory: Address, zk: Address, review: Address) {
        let s = e.storage().instance();
        s.set(&Key::Wasm, &vault_wasm);
        s.set(&Key::Memory, &memory);
        s.set(&Key::Zk, &zk);
        s.set(&Key::Review, &review);
        s.set(&Key::Count, &0u32);
    }

    /// Create the owner's vault for `asset` with `rules` (a hatch_vault::Rules value).
    pub fn create(e: Env, owner: Address, asset: Address, rules: Val) -> Address {
        owner.require_auth();
        let k = Key::Of(owner.clone(), asset.clone());
        if e.storage().persistent().has(&k) {
            panic_with_error!(&e, Error::Exists);
        }
        let mut seed = Bytes::new(&e);
        seed.append(&owner.to_string().to_bytes());
        seed.append(&asset.to_string().to_bytes());
        let salt: BytesN<32> = e.crypto().sha256(&seed).into();
        let s = e.storage().instance();
        let wasm: BytesN<32> = s.get(&Key::Wasm).unwrap();
        let memory: Address = s.get(&Key::Memory).unwrap();
        let zk: Address = s.get(&Key::Zk).unwrap();
        let review: Address = s.get(&Key::Review).unwrap();
        let args: Vec<Val> = (owner.clone(), asset.clone(), rules, memory, zk, review).into_val(&e);
        let vault = e.deployer().with_current_contract(salt).deploy_contract(ContractExecutable::Wasm(wasm), args);
        e.storage().persistent().set(&k, &vault);
        e.storage().persistent().extend_ttl(&k, TTL, TTL);
        let n: u32 = s.get(&Key::Count).unwrap();
        // shortcut: index entries are only extended at create; past ~60 days unused, re-extend them
        e.storage().persistent().set(&Key::At(n), &vault);
        e.storage().persistent().extend_ttl(&Key::At(n), TTL, TTL);
        s.set(&Key::Count, &(n + 1));
        s.extend_ttl(TTL, TTL);
        Created { owner, vault: vault.clone(), asset }.publish(&e);
        vault
    }

    pub fn vault_of(e: Env, owner: Address, asset: Address) -> Option<Address> {
        e.storage().persistent().get(&Key::Of(owner, asset))
    }

    pub fn vaults(e: Env, start: u32, limit: u32) -> Vec<Address> {
        let end = start.saturating_add(limit).min(Self::count(e.clone()));
        let mut out = Vec::new(&e);
        for k in start..end {
            if let Some(v) = e.storage().persistent().get(&Key::At(k)) {
                out.push_back(v);
            }
        }
        out
    }

    pub fn count(e: Env) -> u32 {
        e.storage().instance().get(&Key::Count).unwrap_or(0)
    }

    pub fn parts(e: Env) -> (Address, Address, Address) {
        let s = e.storage().instance();
        (s.get(&Key::Memory).unwrap(), s.get(&Key::Zk).unwrap(), s.get(&Key::Review).unwrap())
    }
}
