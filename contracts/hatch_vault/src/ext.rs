//! Interfaces the vault calls. Blend V2 types mirror the originals field for field.
#![allow(dead_code)]
use soroban_sdk::{contractclient, contracttype, Address, BytesN, Env, Map, String, Vec};

#[contracttype]
#[derive(Clone, Debug)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct Positions {
    pub liabilities: Map<u32, i128>,
    pub collateral: Map<u32, i128>,
    pub supply: Map<u32, i128>,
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
pub trait Pool {
    fn get_config(env: Env) -> PoolConfig;
    fn get_reserve(env: Env, asset: Address) -> Reserve;
    fn get_positions(env: Env, address: Address) -> Positions;
    fn submit(env: Env, from: Address, spender: Address, to: Address, requests: Vec<Request>) -> Positions;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Growth {
    pub from_ledger: u32,
    pub to_ledger: u32,
    pub b_rate_start: i128,
    pub b_rate_end: i128,
    pub dropped: bool,
}

#[contractclient(name = "MemoryClient")]
pub trait Memory {
    fn poke(env: Env, pool: Address) -> bool;
    fn features(env: Env, pool: Address, asset: Address) -> Option<Vec<i64>>;
    fn live_features(env: Env, pool: Address, asset: Address) -> Option<Vec<i64>>;
    fn pair(env: Env, pool: Address, asset: Address, from: u32, to: u32) -> Option<Vec<i64>>;
    fn growth(env: Env, pool: Address, asset: Address, window: u32) -> Option<Growth>;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

#[contractclient(name = "ZkClient")]
pub trait Zk {
    fn current(env: Env) -> Option<BytesN<32>>;
    fn verify(env: Env, hash: BytesN<32>, features: Vec<i64>, proof: Proof) -> bool;
}

#[contractclient(name = "ReviewClient")]
pub trait Review {
    fn blocks_moves_in(env: Env, pool: Address) -> bool;
}

#[allow(unused)]
fn _unused(_: String) {}

// SEP-40 price feed (the pool's own oracle, from get_config)
#[contracttype]
#[derive(Clone, Debug)]
pub enum Asset {
    Stellar(Address),
    Other(soroban_sdk::Symbol),
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "OracleClient")]
pub trait Oracle {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(env: Env) -> u32;
}
