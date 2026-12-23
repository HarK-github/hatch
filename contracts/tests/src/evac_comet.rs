//! AmmLoss on a real Comet (80/20 weighted) pool.
//! A drain = tokens leave the pool without LP tokens being burned (the
//! fingerprint of the Aug 2026 Comet bug). Normal swaps must not fire.
use crate::fixture::*;
use crate::fixture::evac::{Alarm, Client as HatchEvacClient, Error, MinOut, Order};
use soroban_sdk::{
    testutils::{Address as _, BytesN as _, MockAuth, MockAuthInvoke},
    token::TokenClient,
    vec, Address, Bytes, BytesN, Env, IntoVal, Symbol,
};

struct Amm<'a> {
    env: Env,
    a: Address, // 80% weight (like BLND)
    b: Address, // 20% weight (like USDC)
    pool: comet::Client<'a>,
    hatch: HatchEvacClient<'a>,
    bob: Address,
}

fn setup<'a>() -> Amm<'a> {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    let admin = Address::generate(&env);
    let (a, b) = (sac(&env, &admin), sac(&env, &admin));
    mint(&env, &a, &admin, 2_000_000 * UNIT);
    mint(&env, &b, &admin, 50_000 * UNIT);
    let pool = comet::Client::new(&env, &env.register(comet::WASM, ()));
    pool.mock_all_auths().init(
        &admin,
        &vec![&env, a.clone(), b.clone()],
        &vec![&env, 0_8000000, 0_2000000],
        &vec![&env, 1_000 * UNIT, 25 * UNIT],
        &0_0030000,
    );
    pool.mock_all_auths().join_pool(&(9_900 * UNIT), &vec![&env, 1_000_000 * UNIT, 25_000 * UNIT], &admin);
    let bob = Address::generate(&env);
    mint(&env, &a, &bob, 20_000 * UNIT);
    mint(&env, &b, &bob, 500 * UNIT);
    pool.mock_all_auths().join_pool(&(100 * UNIT), &vec![&env, 20_000 * UNIT, 500 * UNIT], &bob);
    let hatch = HatchEvacClient::new(&env, &env.register(evac::WASM, ()));
    Amm { env, a, b, pool, hatch, bob }
}

impl<'a> Amm<'a> {
    fn order(&self, max_bps: u32) -> Order {
        let lp = self.pool.balance(&self.bob);
        let e = &self.env;
        Order {
            owner: self.bob.clone(),
            target: self.pool.address.clone(),
            func: Symbol::new(e, "exit_pool"),
            args: vec![e, lp.into_val(e), vec![e, 0i128, 0i128].into_val(e), self.bob.into_val(e)],
            alarms: vec![e, Alarm::AmmLoss(self.pool.address.clone(), max_bps, soroban_sdk::Vec::new(e))],
            any_of: true,
            min_out: vec![e, MinOut { token: self.a.clone(), amount: 1 }],
            tip_token: self.a.clone(),
            tip: 0,
            valid_until: e.ledger().sequence() + 10_000,
        }
    }

    fn arm(&self, o: &Order) -> BytesN<32> {
        let id = BytesN::<32>::random(&self.env);
        self.hatch.mock_all_auths().arm(&id, o, &Bytes::new(&self.env));
        id
    }

    fn fire(&self, id: &BytesN<32>, o: &Order) -> Result<(), Option<u32>> {
        let sub = [MockAuthInvoke { contract: &o.target, fn_name: "exit_pool", args: o.args.clone(), sub_invokes: &[] }];
        self.env.mock_auths(&[MockAuth {
            address: &o.owner,
            invoke: &MockAuthInvoke {
                contract: &self.hatch.address,
                fn_name: "trigger",
                args: vec![&self.env, id.into_val(&self.env)],
                sub_invokes: &sub,
            },
        }]);
        outcome(self.hatch.try_trigger(id, &o.owner))
    }

    fn held(&self, t: &Address) -> i128 {
        TokenClient::new(&self.env, t).balance(&self.pool.address)
    }

    /// `pct`% of token B leaves the pool with no LP burned.
    fn drain_b(&self, pct: i128) {
        let thief = Address::generate(&self.env);
        let amount = self.held(&self.b) * pct / 100;
        TokenClient::new(&self.env, &self.b).mock_all_auths().transfer(&self.pool.address, &thief, &amount);
    }
}

#[test]
fn amm_loss_fires_on_drain() {
    let m = setup();
    let o = m.order(1_000); // 10%
    let id = m.arm(&o);
    m.drain_b(70); // 70% of the 20%-weight token ≈ 21% of value
    assert_eq!(m.hatch.check(&id), vec![&m.env, true]);
    let before = TokenClient::new(&m.env, &m.a).balance(&m.bob);
    m.fire(&id, &o).unwrap();
    assert!(TokenClient::new(&m.env, &m.a).balance(&m.bob) > before);
    assert_eq!(m.pool.balance(&m.bob), 0);
}

#[test]
fn amm_small_drain_below_threshold_reverts() {
    let m = setup();
    let o = m.order(1_000);
    let id = m.arm(&o);
    m.drain_b(10); // 10% of B ≈ 2% of value
    assert_eq!(m.fire(&id, &o), Err(Some(Error::AlarmNotMet as u32)));
}

#[test]
fn amm_normal_swaps_never_fire() {
    let m = setup();
    let o = m.order(10); // even a 0.1% threshold
    let id = m.arm(&o);
    let trader = Address::generate(&m.env);
    mint(&m.env, &m.a, &trader, 300_000 * UNIT);
    mint(&m.env, &m.b, &trader, 8_000 * UNIT);
    for _ in 0..3 {
        let a_in = m.held(&m.a) / 10; // Comet caps a swap at 1/3 of the balance
        m.pool.mock_all_auths().swap_exact_amount_in(&m.a, &a_in, &m.b, &0, &i128::MAX, &trader);
        let b_in = m.held(&m.b) / 10;
        m.pool.mock_all_auths().swap_exact_amount_in(&m.b, &b_in, &m.a, &0, &i128::MAX, &trader);
    }
    assert_eq!(m.hatch.check(&id), vec![&m.env, false], "swaps change balances, not value per share");
    assert_eq!(m.fire(&id, &o), Err(Some(Error::AlarmNotMet as u32)));
}
