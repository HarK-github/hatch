//! A Blend V2 world for tests: backstop, emitter, Comet BLND:USDC, pool factory,
//! and one pool with XLM, USDC and USTRY reserves priced by our mock oracle.
//! Ported from blend-contract-sdk's `BlendFixture`.
pub use evac::{Alarm, MinOut, Order};
use soroban_sdk::{
    testutils::{Address as _, BytesN as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Bytes, BytesN, Env, IntoVal, String, Symbol, Val, Vec,
};

pub mod pool {
    soroban_sdk::contractimport!(file = "./wasm/pool.wasm");
}
pub mod backstop {
    soroban_sdk::contractimport!(file = "./wasm/backstop.wasm");
}
pub mod emitter {
    soroban_sdk::contractimport!(file = "./wasm/emitter.wasm");
}
pub mod pool_factory {
    soroban_sdk::contractimport!(file = "./wasm/pool_factory.wasm");
}
pub mod comet {
    soroban_sdk::contractimport!(file = "./wasm/comet.wasm");
}
pub mod evac {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/hatch_evac.wasm");
}
pub mod registry {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/hatch_registry.wasm");
}
pub mod guard {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/hatch_guard.wasm");
}
pub mod oracle {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/mock_oracle.wasm");
}

pub const XLM_PRICE: i128 = 0_1000000; // $0.10, 7 decimals
pub const USD: i128 = 1_0000000;
pub const UNIT: i128 = 1_0000000; // 1 token, 7 decimals

pub struct World<'a> {
    pub env: Env,
    pub admin: Address,
    pub xlm: Address,
    pub usdc: Address,
    pub ustry: Address,
    #[allow(dead_code)]
    pub blnd: Address,
    pub oracle: oracle::Client<'a>,
    pub pool: pool::Client<'a>,
    pub backstop: backstop::Client<'a>,
    pub factory: pool_factory::Client<'a>,
    pub hatch: evac::Client<'a>,
}

pub fn reserve_config() -> pool::ReserveConfig {
    pool::ReserveConfig {
        decimals: 7,
        c_factor: 0_7500000,
        l_factor: 0_7500000,
        util: 0_7500000,
        max_util: 0_9500000,
        r_base: 0_0100000,
        r_one: 0_0500000,
        r_two: 0_5000000,
        r_three: 1_5000000,
        reactivity: 0_0000020,
        index: 0,
        supply_cap: 100_000_000_0000000,
        enabled: true,
    }
}

pub fn sac(env: &Env, admin: &Address) -> Address {
    env.register_stellar_asset_contract_v2(admin.clone()).address()
}

pub fn mint(env: &Env, token: &Address, to: &Address, amount: i128) {
    StellarAssetClient::new(env, token).mock_all_auths().mint(to, &amount);
}

pub fn balance(env: &Env, token: &Address, who: &Address) -> i128 {
    TokenClient::new(env, token).balance(who)
}

impl<'a> World<'a> {
    pub fn new() -> World<'a> {
        let env = Env::default();
        env.ledger().with_mut(|l| {
            l.timestamp = 1_740_000_000;
            l.sequence_number = 61_340_000;
            l.max_entry_ttl = 3_110_400;
            l.min_persistent_entry_ttl = 4096;
            l.min_temp_entry_ttl = 16;
        });
        env.cost_estimate().budget().reset_unlimited();
        let admin = Address::generate(&env);
        let blnd = sac(&env, &admin);
        let usdc = sac(&env, &admin);
        let xlm = sac(&env, &admin);
        let ustry = sac(&env, &admin);

        // --- Blend protocol (BlendFixture::deploy) ---
        let emitter = env.register(emitter::WASM, ());
        let backstop = Address::generate(&env);
        let factory = Address::generate(&env);
        let comet = env.register(comet::WASM, ());
        mint(&env, &blnd, &admin, 1_000_0000000 * 2001);
        mint(&env, &usdc, &admin, 25_0000000 * 2001);
        let cometc = comet::Client::new(&env, &comet);
        cometc.mock_all_auths().init(
            &admin,
            &vec![&env, blnd.clone(), usdc.clone()],
            &vec![&env, 0_8000000, 0_2000000],
            &vec![&env, 1_000_0000000, 25_0000000],
            &0_0030000,
        );
        cometc.mock_all_auths().join_pool(
            &199_900_0000000,
            &vec![&env, 1_000_0000000 * 2000, 25_0000000 * 2000],
            &admin,
        );
        StellarAssetClient::new(&env, &blnd).mock_all_auths().set_admin(&emitter);
        emitter::Client::new(&env, &emitter).mock_all_auths().initialize(&blnd, &backstop, &comet);
        env.register_at(
            &backstop,
            backstop::WASM,
            (comet, emitter, blnd.clone(), usdc.clone(), factory.clone(), Vec::<(Address, i128)>::new(&env)),
        );
        let pool_hash = env.deployer().upload_contract_wasm(pool::WASM);
        env.register_at(
            &factory,
            pool_factory::WASM,
            (pool_factory::PoolInitMeta { backstop: backstop.clone(), blnd_id: blnd.clone(), pool_hash },),
        );

        // --- our oracle and the pool ---
        let oracle_id = env.register(oracle::WASM, (Some(admin.clone()),));
        let oracle = oracle::Client::new(&env, &oracle_id);
        let pool_id = pool_factory::Client::new(&env, &factory).mock_all_auths().deploy(
            &admin,
            &String::from_str(&env, "yieldblox-like"),
            &BytesN::<32>::random(&env),
            &oracle_id,
            &0_1000000,
            &4,
            &1_0000000,
        );
        let pool = pool::Client::new(&env, &pool_id);
        for t in [&xlm, &usdc, &ustry] {
            pool.mock_all_auths().queue_set_reserve(t, &reserve_config());
            pool.mock_all_auths().set_reserve(t);
        }
        let bs = backstop::Client::new(&env, &backstop);
        bs.mock_all_auths().deposit(&admin, &pool_id, &50_000_0000000);
        pool.mock_all_auths().set_status(&3);
        pool.mock_all_auths().update_status();

        let hatch_id = env.register(evac::WASM, ());
        let w = World {
            hatch: evac::Client::new(&env, &hatch_id),
            factory: pool_factory::Client::new(&env, &factory),
            env,
            admin,
            xlm,
            usdc,
            ustry,
            blnd,
            oracle,
            pool,
            backstop: bs,
        };
        w.price(&w.xlm.clone(), XLM_PRICE);
        w.price(&w.usdc.clone(), USD);
        w.price(&w.ustry.clone(), USD);
        w
    }

    /// Another pool with the same reserves and oracle; `r_base` sets its base rate.
    pub fn add_pool(&self, name: &str, r_base: u32) -> pool::Client<'a> {
        let env = &self.env;
        let id = self.factory.mock_all_auths().deploy(
            &self.admin,
            &String::from_str(env, name),
            &BytesN::<32>::random(env),
            &self.oracle.address,
            &0_1000000,
            &4,
            &1_0000000,
        );
        let p = pool::Client::new(env, &id);
        for t in [&self.xlm, &self.usdc, &self.ustry] {
            let mut c = reserve_config();
            c.r_base = r_base;
            p.mock_all_auths().queue_set_reserve(t, &c);
            p.mock_all_auths().set_reserve(t);
        }
        self.backstop.mock_all_auths().deposit(&self.admin, &id, &50_000_0000000);
        p.mock_all_auths().set_status(&3);
        p.mock_all_auths().update_status();
        p
    }

    pub fn price(&self, asset: &Address, p: i128) {
        self.oracle.mock_all_auths().set_price(&oracle::Asset::Stellar(asset.clone()), &p);
    }

    pub fn next_ledger(&self, n: u32) {
        self.env.ledger().with_mut(|l| {
            l.sequence_number += n;
            l.timestamp += 5 * n as u64;
        });
    }

    pub fn user(&self, xlm: i128) -> Address {
        let u = Address::generate(&self.env);
        mint(&self.env, &self.xlm, &u, xlm);
        mint(&self.env, &self.usdc, &u, 100 * UNIT); // for tips
        u
    }

    pub fn req(&self, request_type: u32, asset: &Address, amount: i128) -> pool::Request {
        pool::Request { request_type, address: asset.clone(), amount }
    }

    pub fn submit(&self, who: &Address, reqs: Vec<pool::Request>) {
        self.pool.mock_all_auths().submit(who, who, who, &reqs);
    }

    pub fn supply_xlm(&self, who: &Address, amount: i128) {
        self.submit(who, vec![&self.env, self.req(0, &self.xlm, amount)]);
    }

    /// The exit call for "withdraw `amount` XLM from the pool to `owner`".
    pub fn exit_args(&self, owner: &Address, amount: i128) -> Vec<Val> {
        let reqs = vec![&self.env, self.req(1, &self.xlm, amount)];
        vec![
            &self.env,
            owner.into_val(&self.env),
            owner.into_val(&self.env),
            owner.into_val(&self.env),
            reqs.into_val(&self.env),
        ]
    }

    pub fn order(&self, owner: &Address, amount: i128, min_xlm: i128, alarms: Vec<Alarm>) -> Order {
        Order {
            owner: owner.clone(),
            target: self.pool.address.clone(),
            func: Symbol::new(&self.env, "submit"),
            args: self.exit_args(owner, amount),
            alarms,
            any_of: true,
            min_out: vec![&self.env, MinOut { token: self.xlm.clone(), amount: min_xlm }],
            tip_token: self.usdc.clone(),
            tip: UNIT,
            valid_until: self.env.ledger().sequence() + 100_000,
        }
    }

    pub fn arm(&self, order: &Order) -> BytesN<32> {
        let id = BytesN::<32>::random(&self.env);
        self.hatch.mock_all_auths().arm(&id, order, &Bytes::new(&self.env));
        id
    }

    pub fn jump(&self, max_bps: u32) -> Alarm {
        Alarm::OracleJump(
            self.oracle.address.clone(),
            evac::Asset::Stellar(self.ustry.clone()),
            max_bps,
        )
    }
}

/// Ok, a contract error code, or None for a host error (e.g. auth mismatch).
pub fn outcome<T, C>(
    r: Result<Result<T, C>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
) -> Result<(), Option<u32>> {
    match r {
        Ok(_) => Ok(()),
        Err(Ok(e)) if e.is_type(soroban_sdk::xdr::ScErrorType::Contract) => Err(Some(e.get_code())),
        Err(_) => Err(None),
    }
}
