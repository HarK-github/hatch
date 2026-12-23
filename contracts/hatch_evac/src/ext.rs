//! Interfaces of the contracts Hatch reads. Types mirror the originals field for
//! field (Blend V2 `pool`, SEP-40 / Reflector, Comet) so values decode identically.
#![allow(dead_code)] // the traits exist only to generate clients
use soroban_sdk::{contractclient, contracttype, Address, Env, Symbol, Vec};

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

#[contractclient(name = "OracleClient")]
pub trait Oracle {
    fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>>;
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
}

#[contractclient(name = "AmmClient")]
pub trait Amm {
    fn get_tokens(env: Env) -> Vec<Address>;
    fn get_total_supply(env: Env) -> i128;
    fn get_normalized_weight(env: Env, token: Address) -> i128;
}

#[contractclient(name = "RegistryClient")]
pub trait Registry {
    fn status(env: Env, protocol: Symbol) -> u32;
}
