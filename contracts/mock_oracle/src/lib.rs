//! A SEP-40 price oracle we control, for tests and the testnet demo.
//! Same read interface as Reflector (`lastprice`, `prices`, `price`, `decimals`,
//! `resolution`), and it emits Reflector's `["REFLECTOR", "update"]` event shape
//! so the keeper treats it exactly like the real feed.
#![no_std]
use soroban_sdk::{contract, contractevent, contractimpl, contracttype, Address, BytesN, Env, Symbol, Val, Vec};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
enum Key {
    Admin,
    History(Asset), // newest first
}

#[contractevent(topics = ["REFLECTOR", "update"])]
pub struct UpdateEvent {
    #[topic]
    pub timestamp: u64,
    pub update_data: Vec<(Val, i128)>,
}

const KEEP: u32 = 20;

#[contract]
pub struct MockOracle;

#[contractimpl]
impl MockOracle {
    /// `admin = None` makes an open demo oracle: anyone may push prices.
    pub fn __constructor(e: Env, admin: Option<Address>) {
        e.storage().instance().set(&Key::Admin, &admin);
    }

    /// Push a new price round for `asset`.
    pub fn set_price(e: Env, asset: Asset, price: i128) {
        if let Some(admin) = e.storage().instance().get::<_, Option<Address>>(&Key::Admin).unwrap() {
            admin.require_auth();
        }
        let ts = e.ledger().timestamp();
        let key = Key::History(asset.clone());
        let mut h: Vec<PriceData> = e.storage().persistent().get(&key).unwrap_or(Vec::new(&e));
        h.push_front(PriceData { price, timestamp: ts });
        while h.len() > KEEP {
            h.pop_back();
        }
        e.storage().persistent().set(&key, &h);
        let symbol: Val = match asset {
            Asset::Stellar(a) => a.to_val(),
            Asset::Other(s) => s.to_val(),
        };
        let mut data = Vec::new(&e);
        data.push_back((symbol, price));
        UpdateEvent { timestamp: ts, update_data: data }.publish(&e);
    }

    /// Admin can swap the code, like a real upgradeable oracle adapter (demo scene B).
    pub fn upgrade(e: Env, wasm: BytesN<32>) {
        let admin: Option<Address> = e.storage().instance().get(&Key::Admin).unwrap();
        admin.expect("open oracles cannot be upgraded").require_auth();
        e.deployer().update_current_contract(soroban_sdk::ContractExecutable::Wasm(wasm));
    }

    pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
        Self::history(&e, asset).and_then(|h| h.first())
    }

    /// The last `records` rounds, newest first (Reflector's order).
    pub fn prices(e: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        let h = Self::history(&e, asset)?;
        Some(h.slice(0..records.min(h.len())))
    }

    pub fn price(e: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        Self::history(&e, asset)?.iter().find(|p| p.timestamp <= timestamp)
    }

    pub fn decimals(_e: Env) -> u32 {
        7
    }

    pub fn resolution(_e: Env) -> u32 {
        300
    }

    fn history(e: &Env, asset: Asset) -> Option<Vec<PriceData>> {
        e.storage().persistent().get(&Key::History(asset))
    }
}
