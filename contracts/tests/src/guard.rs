//! hatch_guard: a manual exit from the real Blend pool with post-conditions.
use crate::fixture::*;
use crate::fixture::guard::{Amount, Client as HatchGuardClient, Conditions, Error, WASM as GUARD};
use soroban_sdk::{testutils::BytesN as _, vec, BytesN, IntoVal, Symbol, Val, Vec};

fn run(w: &World, g: &HatchGuardClient, who: &soroban_sdk::Address, c: Conditions) -> Result<(), Option<u32>> {
    let args: Vec<Val> = w.exit_args(who, i128::MAX);
    outcome(g.mock_all_auths().try_execute(who, &w.pool.address, &Symbol::new(&w.env, "submit"), &args, &c))
}

fn setup<'a>() -> (World<'a>, HatchGuardClient<'a>, soroban_sdk::Address) {
    let w = World::new();
    let g = HatchGuardClient::new(&w.env, &w.env.register(GUARD, ()));
    let u = w.user(1_000 * UNIT);
    w.supply_xlm(&u, 1_000 * UNIT);
    (w, g, u)
}

fn cond(w: &World, pin: Option<BytesN<32>>, min_xlm: i128) -> Conditions {
    Conditions {
        wasm_pin: pin,
        min_in: vec![&w.env, Amount { token: w.xlm.clone(), amount: min_xlm }],
        max_out: Vec::new(&w.env),
    }
}

#[test]
fn happy_path_with_pin() {
    let (w, g, u) = setup();
    let pin = w.env.deployer().upload_contract_wasm(pool::WASM);
    run(&w, &g, &u, cond(&w, Some(pin), 999 * UNIT)).unwrap();
    assert!(balance(&w.env, &w.xlm, &u) >= 1_000 * UNIT);
}

#[test]
fn short_change_reverts() {
    let (w, g, u) = setup();
    assert_eq!(run(&w, &g, &u, cond(&w, None, 2_000 * UNIT)), Err(Some(Error::ShortChanged as u32)));
    assert_eq!(balance(&w.env, &w.xlm, &u), 0, "nothing moved");
}

#[test]
fn pin_mismatch_reverts() {
    let (w, g, u) = setup();
    let r = run(&w, &g, &u, cond(&w, Some(BytesN::random(&w.env)), 1));
    assert_eq!(r, Err(Some(Error::PinMismatch as u32)));
    let _ = IntoVal::<soroban_sdk::Env, Val>::into_val(&1u32, &w.env);
}
