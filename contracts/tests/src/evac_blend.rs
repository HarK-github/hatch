//! hatch_evac on a real Blend V2 pool. `fire` authorizes exactly the tree a
//! wallet signs: hatch.trigger(id) → pool.submit(args). Nothing else is allowed.
use crate::fixture::*;
use crate::fixture::evac::{Alarm, Error, Order, State};
use soroban_sdk::{
    testutils::{Address as _, BytesN as _, MockAuth, MockAuthInvoke},
    vec, Address, BytesN, IntoVal, Symbol,
};

const BIG: i128 = i128::MAX; // "withdraw everything": Blend caps it at the balance

fn fire(w: &World, id: &BytesN<32>, o: &Order, keeper: &Address) -> Result<(), Option<u32>> {
    fire_signed(w, id, o, &o.args, keeper)
}

/// The owner signed `signed_args` for the exit; the stored order may differ.
fn fire_signed(
    w: &World,
    id: &BytesN<32>,
    o: &Order,
    signed_args: &soroban_sdk::Vec<soroban_sdk::Val>,
    keeper: &Address,
) -> Result<(), Option<u32>> {
    let sub = [MockAuthInvoke {
        contract: &o.target,
        fn_name: "submit",
        args: signed_args.clone(),
        sub_invokes: &[],
    }];
    w.env.mock_auths(&[MockAuth {
        address: &o.owner,
        invoke: &MockAuthInvoke {
            contract: &w.hatch.address,
            fn_name: "trigger",
            args: vec![&w.env, id.into_val(&w.env)],
            sub_invokes: &sub,
        },
    }]);
    outcome(w.hatch.try_trigger(id, keeper))
}

fn setup<'a>() -> (World<'a>, Address, Address) {
    let w = World::new();
    let alice = w.user(90_000 * UNIT);
    let bob = w.user(10_000 * UNIT);
    w.supply_xlm(&alice, 90_000 * UNIT);
    w.supply_xlm(&bob, 10_000 * UNIT);
    (w, alice, bob)
}

fn xlm_supply(w: &World, who: &Address) -> i128 {
    w.pool.get_positions(who).supply.get(0).unwrap_or(0)
}

// ---------- OracleJump ----------

#[test]
fn oracle_jump_fires_pays_owner_and_tips_keeper() {
    let (w, _alice, bob) = setup();
    let o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, w.jump(5_000)]);
    let id = w.arm(&o);
    let keeper = Address::generate(&w.env);

    w.price(&w.ustry, 100 * USD);
    assert_eq!(w.hatch.check(&id), vec![&w.env, true]);
    fire(&w, &id, &o, &keeper).unwrap();

    assert!(balance(&w.env, &w.xlm, &bob) >= 10_000 * UNIT);
    assert_eq!(xlm_supply(&w, &bob), 0);
    assert_eq!(balance(&w.env, &w.usdc, &keeper), UNIT);
    assert_eq!(w.hatch.get(&id).state, State::Fired);
}

#[test]
fn oracle_small_move_reverts() {
    let (w, _alice, bob) = setup();
    let o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, w.jump(5_000)]);
    let id = w.arm(&o);
    w.price(&w.ustry, USD * 12 / 10); // +20%
    assert_eq!(fire(&w, &id, &o, &bob), Err(Some(Error::AlarmNotMet as u32)));
    assert_eq!(xlm_supply(&w, &bob), 10_000 * UNIT);
}

/// YieldBlox pattern: a collateral's price is pumped 100×, then the attacker
/// borrows the pool's XLM. Bob (Hatch) is out on the price round; Alice is stuck.
#[test]
fn yieldblox_pattern_bob_out_alice_stuck() {
    let (w, alice, bob) = setup();
    let id = w.arm(&w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, w.jump(5_000)]));
    let o = w.hatch.get(&id).order;

    let attacker = Address::generate(&w.env);
    mint(&w.env, &w.ustry, &attacker, 500 * UNIT);
    w.submit(&attacker, vec![&w.env, w.req(2, &w.ustry, 500 * UNIT)]);

    w.next_ledger(1);
    w.price(&w.ustry, 100 * USD); // the manipulated round
    fire(&w, &id, &o, &Address::generate(&w.env)).unwrap(); // keeper, same ledger

    w.next_ledger(1);
    w.submit(&attacker, vec![&w.env, w.req(4, &w.xlm, 85_000 * UNIT)]); // drain to ~94%

    assert!(balance(&w.env, &w.xlm, &bob) >= 10_000 * UNIT, "Bob got out whole");
    let stuck = w
        .pool
        .mock_all_auths()
        .try_submit(&alice, &alice, &alice, &vec![&w.env, w.req(1, &w.xlm, BIG)]);
    assert!(stuck.is_err(), "Alice can't withdraw: the reserve is borrowed out");
}

// ---------- trust properties ----------

#[test]
fn cannot_redirect_payout() {
    let (w, _alice, bob) = setup();
    let thief = Address::generate(&w.env);
    // A buggy or malicious app stored an order paying the thief...
    let mut o = w.order(&bob, BIG, 1, vec![&w.env, w.jump(5_000)]);
    let signed = o.args.clone(); // ...but Bob's wallet signed "to = Bob".
    let reqs = vec![&w.env, w.req(1, &w.xlm, BIG)];
    o.args = vec![
        &w.env,
        bob.into_val(&w.env),
        bob.into_val(&w.env),
        thief.into_val(&w.env),
        reqs.into_val(&w.env),
    ];
    let id = w.arm(&o);
    w.price(&w.ustry, 100 * USD);
    assert_eq!(fire_signed(&w, &id, &o, &signed, &thief), Err(None), "host rejects the changed tree");
    assert_eq!(balance(&w.env, &w.xlm, &thief), 0);
    assert_eq!(xlm_supply(&w, &bob), 10_000 * UNIT);
}

#[test]
fn spent_order_cannot_refire_and_tip_paid_once() {
    let (w, _alice, bob) = setup();
    let o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, w.jump(5_000)]);
    let id = w.arm(&o);
    let k = Address::generate(&w.env);
    w.price(&w.ustry, 100 * USD);
    fire(&w, &id, &o, &k).unwrap();
    assert_eq!(fire(&w, &id, &o, &k), Err(Some(Error::NotOpen as u32)));
    assert_eq!(balance(&w.env, &w.usdc, &k), UNIT);
}

#[test]
fn expired_order_rejected() {
    let (w, _alice, bob) = setup();
    let mut o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, w.jump(5_000)]);
    o.valid_until = w.env.ledger().sequence() + 10;
    let id = w.arm(&o);
    w.next_ledger(11);
    w.price(&w.ustry, 100 * USD);
    assert_eq!(fire(&w, &id, &o, &bob), Err(Some(Error::Expired as u32)));
}

#[test]
fn cancel_refunds_tip_and_blocks_firing() {
    let (w, _alice, bob) = setup();
    let o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, w.jump(5_000)]);
    let before = balance(&w.env, &w.usdc, &bob);
    let id = w.arm(&o);
    assert_eq!(balance(&w.env, &w.usdc, &bob), before - UNIT);
    w.hatch.mock_all_auths().cancel(&id);
    assert_eq!(balance(&w.env, &w.usdc, &bob), before);
    w.price(&w.ustry, 100 * USD);
    assert_eq!(fire(&w, &id, &o, &bob), Err(Some(Error::NotOpen as u32)));
}

#[test]
fn short_paid_reverts() {
    let (w, _alice, bob) = setup();
    let o = w.order(&bob, BIG, 20_000 * UNIT, vec![&w.env, w.jump(5_000)]); // expects more than Bob has
    let id = w.arm(&o);
    w.price(&w.ustry, 100 * USD);
    assert_eq!(fire(&w, &id, &o, &bob), Err(Some(Error::ShortPaid as u32)));
    assert_eq!(xlm_supply(&w, &bob), 10_000 * UNIT);
}

#[test]
fn arm_rejects_bad_orders() {
    let (w, _alice, bob) = setup();
    let mut o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, w.jump(5_000)]);
    o.min_out = soroban_sdk::Vec::new(&w.env); // nothing guarantees the owner is paid
    let id = BytesN::<32>::random(&w.env);
    let r = w.hatch.mock_all_auths().try_arm(&id, &o, &soroban_sdk::Bytes::new(&w.env));
    assert_eq!(outcome(r), Err(Some(Error::BadOrder as u32)));

    let mut o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, w.jump(5_000)]);
    o.valid_until = w.env.ledger().sequence() + 3_110_401; // past maxEntryTTL
    let r = w.hatch.mock_all_auths().try_arm(&id, &o, &soroban_sdk::Bytes::new(&w.env));
    assert_eq!(outcome(r), Err(Some(Error::BadOrder as u32)));
}

// ---------- Blend behaviour Hatch relies on ----------

/// Spike S2: an order signed months ago with amount = i128::MAX still takes the
/// whole balance, interest included.
#[test]
fn max_withdraw_after_interest() {
    let (w, _alice, bob) = setup();
    let borrower = w.user(0);
    mint(&w.env, &w.usdc, &borrower, 100_000 * UNIT);
    w.submit(&borrower, vec![&w.env, w.req(2, &w.usdc, 100_000 * UNIT), w.req(4, &w.xlm, 50_000 * UNIT)]);
    let mut o = w.order(&bob, BIG, 10_000 * UNIT, vec![&w.env, w.jump(5_000)]);
    o.valid_until = w.env.ledger().sequence() + 17_280 * 31;
    let id = w.arm(&o);
    w.next_ledger(17_280 * 30); // ~30 days of interest
    w.price(&w.xlm, XLM_PRICE);
    w.price(&w.usdc, USD);
    w.price(&w.ustry, 100 * USD);
    fire(&w, &id, &o, &bob).unwrap();
    assert!(balance(&w.env, &w.xlm, &bob) > 10_000 * UNIT, "interest included");
    assert_eq!(xlm_supply(&w, &bob), 0);
}

#[test]
fn partial_tranche_lands_when_full_cannot() {
    let (w, _alice, bob) = setup();
    let full = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, w.jump(5_000)]);
    let part = w.order(&bob, 4_000 * UNIT, 3_999 * UNIT, vec![&w.env, w.jump(5_000)]);
    let (idf, idp) = (w.arm(&full), w.arm(&part));
    let borrower = w.user(0);
    mint(&w.env, &w.usdc, &borrower, 200_000 * UNIT);
    w.submit(&borrower, vec![&w.env, w.req(2, &w.usdc, 200_000 * UNIT), w.req(4, &w.xlm, 95_000 * UNIT)]);
    w.price(&w.ustry, 100 * USD);
    assert!(fire(&w, &idf, &full, &bob).is_err(), "100% can't leave: utilization would pass 100%");
    fire(&w, &idp, &part, &bob).unwrap();
    assert!(balance(&w.env, &w.xlm, &bob) >= 4_000 * UNIT);
}

// ---------- PoolStatus ----------

#[test]
fn pool_status_fires_on_on_ice() {
    let (w, _alice, bob) = setup();
    let alarm = Alarm::PoolStatus(w.pool.address.clone(), 2);
    let o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, alarm]);
    let id = w.arm(&o);
    assert_eq!(fire(&w, &id, &o, &bob), Err(Some(Error::AlarmNotMet as u32)), "active pool: no fire");

    // Backstop depositors queue 40% to leave → Blend puts the pool on-ice.
    w.backstop.mock_all_auths().queue_withdrawal(&w.admin, &w.pool.address, &20_000_0000000);
    w.pool.update_status();
    assert!(w.pool.get_config().status >= 2);
    fire(&w, &id, &o, &bob).unwrap();
    assert!(balance(&w.env, &w.xlm, &bob) >= 10_000 * UNIT);
}

#[test]
fn withdraw_works_when_frozen() {
    let (w, _alice, bob) = setup();
    let o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, Alarm::PoolStatus(w.pool.address.clone(), 4)]);
    let id = w.arm(&o);
    w.pool.mock_all_auths().set_status(&4); // admin freeze
    fire(&w, &id, &o, &bob).unwrap();
    assert!(balance(&w.env, &w.xlm, &bob) >= 10_000 * UNIT);
}

// ---------- Utilization ----------

#[test]
fn utilization_fires_above_limit_not_below() {
    let (w, _alice, bob) = setup();
    let alarm = Alarm::Utilization(w.pool.address.clone(), w.xlm.clone(), 8_500);
    let o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, alarm]);
    let id = w.arm(&o);
    let whale = w.user(0);
    mint(&w.env, &w.usdc, &whale, 200_000 * UNIT);
    w.submit(&whale, vec![&w.env, w.req(2, &w.usdc, 200_000 * UNIT), w.req(4, &w.xlm, 80_000 * UNIT)]);
    assert_eq!(fire(&w, &id, &o, &bob), Err(Some(Error::AlarmNotMet as u32)), "80% < 85%");
    w.submit(&whale, vec![&w.env, w.req(4, &w.xlm, 8_000 * UNIT)]); // 88%
    fire(&w, &id, &o, &bob).unwrap();
    assert!(balance(&w.env, &w.xlm, &bob) >= 10_000 * UNIT);
}

// ---------- CodeChanged ----------

#[test]
fn code_changed_fires_on_upgrade_not_before() {
    let (w, _alice, bob) = setup();
    let real = w.env.deployer().upload_contract_wasm(oracle::WASM);
    let alarm = Alarm::CodeChanged(w.oracle.address.clone(), real);
    let o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, alarm]);
    let id = w.arm(&o);
    assert_eq!(fire(&w, &id, &o, &bob), Err(Some(Error::AlarmNotMet as u32)), "same code");

    let other = w.env.deployer().upload_contract_wasm(emitter::WASM);
    w.oracle.mock_all_auths().upgrade(&other); // the adapter is swapped
    assert_eq!(w.hatch.check(&id), vec![&w.env, true]);
    fire(&w, &id, &o, &bob).unwrap();
    assert!(balance(&w.env, &w.xlm, &bob) >= 10_000 * UNIT);
}

// ---------- RegistryAlarm ----------

#[test]
fn registry_alarm_fires_on_watcher_flag() {
    let (w, _alice, bob) = setup();
    let reg = registry::Client::new(&w.env, &w.env.register(registry::WASM, ()));
    let proto = Symbol::new(&w.env, "yieldblox");
    let watcher = Address::generate(&w.env);
    reg.mock_all_auths().register(&proto, &w.admin);
    reg.mock_all_auths().set_watcher(&proto, &Some(watcher.clone()));

    let o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, Alarm::RegistryAlarm(reg.address.clone(), proto.clone())]);
    let id = w.arm(&o);
    assert_eq!(fire(&w, &id, &o, &bob), Err(Some(Error::AlarmNotMet as u32)));
    reg.mock_all_auths()
        .set_status(&proto, &watcher, &2, &soroban_sdk::String::from_str(&w.env, "oracle exploit"));
    fire(&w, &id, &o, &bob).unwrap();
    assert!(balance(&w.env, &w.xlm, &bob) >= 10_000 * UNIT);
}

// ---------- combining alarms ----------

#[test]
fn any_of_and_all_of() {
    let (w, _alice, bob) = setup();
    let status = Alarm::PoolStatus(w.pool.address.clone(), 2);
    let mut all = w.order(&bob, 5_000 * UNIT, 4_999 * UNIT, vec![&w.env, w.jump(5_000), status.clone()]);
    all.any_of = false;
    let any = w.order(&bob, 5_000 * UNIT, 4_999 * UNIT, vec![&w.env, w.jump(5_000), status]);
    let (ida, idy) = (w.arm(&all), w.arm(&any));
    w.price(&w.ustry, 100 * USD); // only the price alarm is true
    assert_eq!(w.hatch.check(&ida), vec![&w.env, true, false]);
    assert_eq!(fire(&w, &ida, &all, &bob), Err(Some(Error::AlarmNotMet as u32)));
    fire(&w, &idy, &any, &bob).unwrap();
}

#[test]
fn broken_alarm_source_does_not_block_others() {
    let (w, _alice, bob) = setup();
    // the "oracle" is a token contract: calling prices() on it fails
    let broken = Alarm::OracleJump(w.usdc.clone(), crate::fixture::evac::Asset::Other(Symbol::new(&w.env, "X")), 1);
    let status = Alarm::PoolStatus(w.pool.address.clone(), 4);
    let o = w.order(&bob, BIG, 9_999 * UNIT, vec![&w.env, broken, status]);
    let id = w.arm(&o);
    assert_eq!(w.hatch.check(&id), vec![&w.env, false, false]);
    w.pool.mock_all_auths().set_status(&4);
    assert_eq!(w.hatch.check(&id), vec![&w.env, false, true]);
    fire(&w, &id, &o, &bob).unwrap();
}
