//! hatch_registry: where each protocol publishes how to exit it.
//! Official plans come from the protocol's admin; anyone may publish an
//! unofficial one. A watcher key (set by the admin) can only change status.
//! No upgrade function: this contract can't be changed after deployment.
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address, BytesN, Env,
    String, Symbol, Vec,
};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Pinned {
    pub contract: Address,
    pub wasm: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExitSpec {
    pub target: Address,
    pub func: Symbol,
    pub about: String,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExitPlan {
    pub contracts: Vec<Pinned>,
    pub exits: Vec<ExitSpec>,
    /// IPFS CID and sha256 of the Hatch app build that knows this protocol.
    pub app_cid: String,
    pub app_hash: BytesN<32>,
    pub version: u32,
}

/// 0 = ok, 1 = warning, 2 = compromised (fires `RegistryAlarm`).
pub const OK: u32 = 0;
pub const COMPROMISED: u32 = 2;

#[contracttype]
enum Key {
    Admin(Symbol),
    Watcher(Symbol),
    Official(Symbol),
    Unofficial(Symbol, Address),
    Authors(Symbol),
    Status(Symbol),
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    Exists = 1,
    Unknown = 2,
    NotAllowed = 3,
    BadStatus = 4,
}

#[contractevent(topics = ["hatch_registry", "status"])]
pub struct StatusChanged {
    #[topic]
    pub protocol: Symbol,
    pub status: u32,
    pub by: Address,
    pub note: String,
}

#[contractevent(topics = ["hatch_registry", "plan"])]
pub struct PlanPublished {
    #[topic]
    pub protocol: Symbol,
    pub author: Address,
    pub official: bool,
}

#[contract]
pub struct HatchRegistry;

#[contractimpl]
impl HatchRegistry {
    pub fn register(e: Env, protocol: Symbol, admin: Address) {
        admin.require_auth();
        if e.storage().persistent().has(&Key::Admin(protocol.clone())) {
            panic_with_error!(&e, Error::Exists);
        }
        e.storage().persistent().set(&Key::Admin(protocol), &admin);
    }

    pub fn publish(e: Env, protocol: Symbol, plan: ExitPlan) {
        let admin = admin(&e, &protocol);
        admin.require_auth();
        e.storage().persistent().set(&Key::Official(protocol.clone()), &plan);
        PlanPublished { protocol, author: admin, official: true }.publish(&e);
    }

    pub fn publish_unofficial(e: Env, author: Address, protocol: Symbol, plan: ExitPlan) {
        author.require_auth();
        let akey = Key::Authors(protocol.clone());
        let mut authors: Vec<Address> = e.storage().persistent().get(&akey).unwrap_or(Vec::new(&e));
        if !authors.contains(&author) {
            authors.push_back(author.clone());
            e.storage().persistent().set(&akey, &authors);
        }
        e.storage().persistent().set(&Key::Unofficial(protocol.clone(), author.clone()), &plan);
        PlanPublished { protocol, author, official: false }.publish(&e);
    }

    pub fn set_watcher(e: Env, protocol: Symbol, watcher: Option<Address>) {
        admin(&e, &protocol).require_auth();
        let key = Key::Watcher(protocol);
        match watcher {
            Some(w) => e.storage().persistent().set(&key, &w),
            None => e.storage().persistent().remove(&key),
        }
    }

    /// `by` must be the admin or the current watcher.
    pub fn set_status(e: Env, protocol: Symbol, by: Address, status: u32, note: String) {
        by.require_auth();
        let watcher: Option<Address> = e.storage().persistent().get(&Key::Watcher(protocol.clone()));
        if by != admin(&e, &protocol) && Some(by.clone()) != watcher {
            panic_with_error!(&e, Error::NotAllowed);
        }
        if status > COMPROMISED {
            panic_with_error!(&e, Error::BadStatus);
        }
        e.storage().persistent().set(&Key::Status(protocol.clone()), &status);
        StatusChanged { protocol, status, by, note }.publish(&e);
    }

    pub fn status(e: Env, protocol: Symbol) -> u32 {
        e.storage().persistent().get(&Key::Status(protocol)).unwrap_or(OK)
    }

    /// The official plan if there is one.
    pub fn plan(e: Env, protocol: Symbol) -> Option<ExitPlan> {
        e.storage().persistent().get(&Key::Official(protocol))
    }

    pub fn unofficial(e: Env, protocol: Symbol, author: Address) -> Option<ExitPlan> {
        e.storage().persistent().get(&Key::Unofficial(protocol, author))
    }

    pub fn authors(e: Env, protocol: Symbol) -> Vec<Address> {
        e.storage().persistent().get(&Key::Authors(protocol)).unwrap_or(Vec::new(&e))
    }

    pub fn admin(e: Env, protocol: Symbol) -> Address {
        admin(&e, &protocol)
    }

    pub fn watcher(e: Env, protocol: Symbol) -> Option<Address> {
        e.storage().persistent().get(&Key::Watcher(protocol))
    }
}

fn admin(e: &Env, protocol: &Symbol) -> Address {
    e.storage()
        .persistent()
        .get(&Key::Admin(protocol.clone()))
        .unwrap_or_else(|| panic_with_error!(e, Error::Unknown))
}
