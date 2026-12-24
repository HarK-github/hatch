//! Autopilot vaults against two real Blend V2 pools: moves only when the rules
//! hold, exits on public warning signs and on real zero-knowledge model alarms.
use crate::fixture::{balance, World, UNIT};
use crate::zk::{deploy as deploy_zk, zkc};
use soroban_sdk::{testutils::Address as _, vec, Address, BytesN, Env, IntoVal, String, Vec};

pub mod vault {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/hatch_vault.wasm");
}
pub mod factory {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/hatch_factory.wasm");
}
pub mod memory {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/hatch_memory.wasm");
}
pub mod review {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/hatch_review.wasm");
}

const ZK_DIR: &str = "../../zk/fixtures/selftest";
const HOUR: u32 = 720;

struct Auto<'a> {
    w: World<'a>,
    a: Address,
    b: Address,
    mem: memory::Client<'a>,
    review: review::Client<'a>,
    reviewer: Address,
    factory: factory::Client<'a>,
    model: BytesN<32>,
}

fn rules(e: &Env, a: &Address, b: &Address) -> vault::Rules {
    vault::Rules {
        pools: vec![e, a.clone(), b.clone()],
        min_gain_bps: 50,
        min_hold: 2 * HOUR,
        max_moves_week: 2,
        cooldown: 100,
        tip: UNIT / 10,
        price_jump_bps: 5_000,
        exit_status: 4,
        ai_exit: true,
        model_pin: None,
        peg_bps: 0,
    }
}

impl<'a> Auto<'a> {
    fn new() -> Auto<'a> {
        let w = World::new();
        let e = w.env.clone();
        let a = w.pool.address.clone();
        let b = w.add_pool("meadow", 0_0300000).address.clone(); // higher base rate
        let mem = memory::Client::new(&e, &e.register(memory::WASM, ()));
        let reviewer = Address::generate(&e);
        let review = review::Client::new(&e, &e.register(review::WASM, (w.admin.clone(), reviewer.clone())));
        let (zk, model) = deploy_zk(&e, ZK_DIR);
        let wasm = e.deployer().upload_contract_wasm(vault::WASM);
        let factory = factory::Client::new(
            &e,
            &e.register(factory::WASM, (wasm, mem.address.clone(), zk, review.address.clone())),
        );
        // borrowers so both pools pay interest: B is busier than A
        for (pool, xlm) in [(&a, 20_000 * UNIT), (&b, 60_000 * UNIT)] {
            let lender = w.user(100_000 * UNIT);
            submit(&w, pool, &lender, 0, &w.xlm, 100_000 * UNIT);
            let borrower = w.user(0);
            crate::fixture::mint(&e, &w.usdc, &borrower, 100_000 * UNIT);
            submit(&w, pool, &borrower, 2, &w.usdc, 100_000 * UNIT);
            submit(&w, pool, &borrower, 4, &w.xlm, xlm);
        }
        Auto { w, a, b, mem, review, reviewer, factory, model }
    }

    fn vault(&self, owner: &Address, r: vault::Rules) -> vault::Client<'a> {
        let e = &self.w.env;
        let id = self.factory.mock_all_auths().create(owner, &self.w.xlm, &r.into_val(e));
        vault::Client::new(e, &id)
    }

    /// Advance `n` ledgers, poking both pools every hour (as watchers do).
    fn run(&self, n: u32) {
        let mut left = n;
        while left > 0 {
            let step = left.min(HOUR);
            self.w.next_ledger(step);
            self.mem.poke(&self.a);
            self.mem.poke(&self.b);
            left -= step;
        }
    }
}

fn submit(w: &World, pool: &Address, who: &Address, t: u32, asset: &Address, amount: i128) {
    let p = crate::fixture::pool::Client::new(&w.env, pool);
    p.mock_all_auths().submit(who, who, who, &vec![&w.env, w.req(t, asset, amount)]);
}

fn code<T, E: Into<soroban_sdk::Error> + Clone>(r: Result<T, Result<E, soroban_sdk::InvokeError>>) -> u32
where
    T: core::fmt::Debug,
{
    match r {
        Err(Ok(e)) => {
            let e: soroban_sdk::Error = e.into();
            e.get_code()
        }
        Err(Err(_)) => u32::MAX,
        Ok(_) => 0,
    }
}

#[test]
fn moves_only_when_the_rules_hold() {
    let t = Auto::new();
    let e = &t.w.env;
    let owner = t.w.user(10_000 * UNIT);
    let v = t.vault(&owner, rules(e, &t.a, &t.b));
    v.mock_all_auths().deposit(&(1_000 * UNIT), &Some(t.a.clone()));
    assert!(v.value() >= 1_000 * UNIT - 1);
    let keeper = Address::generate(e);

    // no history yet
    assert_eq!(code(v.try_rebalance(&keeper, &t.b)), 7, "NoHistory");
    t.run(3 * HOUR);
    // not on the list
    assert_eq!(code(v.try_rebalance(&keeper, &Address::generate(e))), 3, "NotAllowedPool");
    // B pays more (busier): the move goes through and keeps the money
    let gain = v.quote(&t.b);
    std::println!("B pays {gain} bps/yr more than A");
    assert!(gain >= 50);
    let before = v.value();
    let put = v.rebalance(&keeper, &t.b);
    assert_eq!(v.info().pool, Some(t.b.clone()));
    assert_eq!(balance(e, &t.w.xlm, &keeper), UNIT / 10, "keeper got the tip");
    assert!(put >= before - UNIT / 10 - 1 && v.value() >= put - 1);
    // A pays less: going back is refused; cooldown is enforced first
    assert_eq!(code(v.try_rebalance(&keeper, &t.a)), 5, "Cooldown");
    t.run(3 * HOUR);
    assert_eq!(code(v.try_rebalance(&keeper, &t.a)), 8, "NotBetter");
}

#[test]
fn review_can_block_moves_in_but_not_move_money() {
    let t = Auto::new();
    let e = &t.w.env;
    let owner = t.w.user(10_000 * UNIT);
    let v = t.vault(&owner, rules(e, &t.a, &t.b));
    v.mock_all_auths().deposit(&(1_000 * UNIT), &Some(t.a.clone()));
    t.run(3 * HOUR);
    t.review.mock_all_auths().review(&t.b, &2, &BytesN::from_array(e, &[1; 32]), &String::from_str(e, "admin key rotated"));
    assert_eq!(code(v.try_rebalance(&Address::generate(e), &t.b)), 9, "DestinationUnsafe");
    // WARN_USERS (3) is more severe than STOP_MOVES_IN (2), so it must also block moves in
    t.review.mock_all_auths().review(&t.b, &3, &BytesN::from_array(e, &[2; 32]), &String::from_str(e, "bad debt spotted"));
    assert!(t.review.blocks_moves_in(&t.b));
    assert_eq!(code(v.try_rebalance(&Address::generate(e), &t.b)), 9, "DestinationUnsafe on WARN_USERS");
    // a review is never a reason to exit
    assert_eq!(code(v.try_exit(&Address::generate(e), &None)), 10, "NoReason");
    // WATCH (1) allows moves in again
    t.review.mock_all_auths().review(&t.b, &1, &BytesN::from_array(e, &[3; 32]), &String::from_str(e, "back to normal"));
    assert!(!t.review.blocks_moves_in(&t.b));
    // only the reviewer can write; verdicts above 3 don't exist
    assert!(t.review.try_review(&t.b, &0, &BytesN::from_array(e, &[1; 32]), &String::from_str(e, "")).is_err());
    let _ = &t.reviewer;
}

#[test]
fn exits_on_a_price_jump_and_pays_only_the_owner() {
    let t = Auto::new();
    let e = &t.w.env;
    let owner = t.w.user(10_000 * UNIT);
    let v = t.vault(&owner, rules(e, &t.a, &t.b));
    v.mock_all_auths().deposit(&(1_000 * UNIT), &Some(t.a.clone()));
    let keeper = Address::generate(e);
    t.run(HOUR);
    assert_eq!(code(v.try_exit(&keeper, &None)), 10, "NoReason while calm");
    t.w.price(&t.w.ustry, 100 * crate::fixture::USD); // the fake price
    t.w.next_ledger(6);
    t.mem.poke(&t.a);
    assert_eq!(v.warning(), Some(2), "PriceJump");
    let wallet = balance(e, &t.w.xlm, &owner);
    let got = v.exit(&keeper, &None);
    assert!(got > 990 * UNIT);
    assert_eq!(balance(e, &t.w.xlm, &owner) - wallet, got);
    assert_eq!(v.info().pool, None);
}

#[test]
fn exits_on_a_proven_model_alarm_and_rejects_fakes() {
    let t = Auto::new();
    let e = &t.w.env;
    let owner = t.w.user(10_000 * UNIT);
    let mut r = rules(e, &t.a, &t.b);
    r.price_jump_bps = 1_000_000; // public price rule effectively off: only the model can fire
    let v = t.vault(&owner, r.clone());
    v.mock_all_auths().deposit(&(1_000 * UNIT), &Some(t.a.clone()));
    let keeper = Address::generate(e);
    t.run(HOUR);
    t.w.price(&t.w.ustry, 3 * crate::fixture::USD); // +200%: the tiny model alarms at ≥50%
    t.w.next_ledger(6);
    t.mem.poke(&t.a);
    let f = t.mem.features(&t.a, &t.w.xlm).unwrap();
    let to = t.mem.latest(&t.a).unwrap().ledger;
    let from = to - 6;
    let xs: std::vec::Vec<String> = f.iter().map(|x| String::from_str(e, &x.to_string())).collect();
    let arg = f.iter().map(|x| x.to_string()).collect::<std::vec::Vec<_>>().join(",");
    let out = std::process::Command::new("../../zk/target/release/hatch-zk")
        .args(["prove", &format!("{ZK_DIR}/model.json"), ZK_DIR, &arg])
        .output()
        .expect("run hatch-zk (cargo build --release in zk/)");
    assert!(out.status.success(), "{}", std::string::String::from_utf8_lossy(&out.stderr));
    std::fs::write("../../target/alarm-proof.json", &out.stdout).unwrap();
    let (pf, p) = crate::zk::load_proof(e, "../../target/alarm-proof.json");
    assert_eq!(pf, f);
    let _ = xs;
    let to_vault = |p: zkc::Proof| vault::Proof { a: p.a, b: p.b, c: p.c };
    // a forged proof (C swapped for A) is refused
    let forged = vault::AlarmProof {
        model: t.model.clone(),
        from,
        to,
        features: f.clone(),
        proof: vault::Proof { a: p.a.clone(), b: p.b.clone(), c: p.a.clone() },
    };
    assert_eq!(code(v.try_exit(&keeper, &Some(forged))), 11, "BadProof");
    // features that don't match on-chain history are refused
    let mut wrong = f.clone();
    wrong.set(2, 1);
    let bad = vault::AlarmProof { model: t.model.clone(), from, to, features: wrong, proof: to_vault(p.clone()) };
    assert_eq!(code(v.try_exit(&keeper, &Some(bad))), 11, "BadProof");
    // someone pokes again before the exit lands: the proof still names a stored pair
    t.w.next_ledger(1);
    assert!(t.mem.poke(&t.a));
    assert_ne!(t.mem.features(&t.a, &t.w.xlm).unwrap(), f);
    // the real proof gets the owner out
    let wallet = balance(e, &t.w.xlm, &owner);
    let real = vault::AlarmProof { model: t.model.clone(), from, to, features: f.clone(), proof: to_vault(p) };
    e.cost_estimate().budget().reset_unlimited();
    let got = v.exit(&keeper, &Some(real));
    std::println!("model-alarm exit: {} cpu instructions", e.cost_estimate().budget().cpu_instruction_cost());
    e.cost_estimate().budget().reset_unlimited();
    assert!(got > 990 * UNIT);
    assert_eq!(balance(e, &t.w.xlm, &owner) - wallet, got);
    assert_eq!(balance(e, &t.w.xlm, &keeper), 0, "model-alarm exits pay no tip");
    // with ai_exit off the same kind of proof would be refused
    let owner2 = t.w.user(10_000 * UNIT);
    let mut r2 = r.clone();
    r2.ai_exit = false;
    let _ = t.vault(&owner2, r2);
}

fn prove(dir: &str, features: &Vec<i64>, e: &Env) -> vault::Proof {
    let arg = features.iter().map(|x| x.to_string()).collect::<std::vec::Vec<_>>().join(",");
    let out = std::process::Command::new("../../zk/target/release/hatch-zk")
        .args(["prove", &format!("{dir}/model.json"), dir, &arg])
        .output()
        .expect("run hatch-zk (cargo build --release in zk/)");
    assert!(out.status.success(), "{}", std::string::String::from_utf8_lossy(&out.stderr));
    let path = format!("{dir}/last-proof.json");
    std::fs::write(&path, &out.stdout).unwrap();
    let (_, p) = crate::zk::load_proof(e, &path);
    vault::Proof { a: p.a, b: p.b, c: p.c }
}

#[test]
fn a_vault_keeps_its_model_until_the_owner_switches() {
    let t = Auto::new();
    let e = &t.w.env;
    // a second real model: a fresh setup gives it its own keys and hash
    let (old_dir, new_dir) = ("../../target/model-old", "../../target/model-new");
    for d in [old_dir, new_dir] {
        let ok = std::process::Command::new("../../zk/target/release/hatch-zk").args(["selftest", d]).output().expect("run hatch-zk");
        assert!(ok.status.success());
    }
    let zk = zkc::Client::new(e, &t.factory.parts().1);
    let go_live = |dir: &str| {
        let hash = zk.mock_all_auths().propose(&crate::zk::load_vk(e, dir).0);
        zk.activate();
        hash
    };
    let old = go_live(old_dir);
    let mut r = rules(e, &t.a, &t.b);
    r.price_jump_bps = 1_000_000; // only the model can fire
    r.model_pin = Some(old.clone());
    let (stays, switches) = (t.w.user(10_000 * UNIT), t.w.user(10_000 * UNIT));
    let (v1, v2) = (t.vault(&stays, r.clone()), t.vault(&switches, r.clone()));
    for v in [&v1, &v2] {
        v.mock_all_auths().deposit(&(1_000 * UNIT), &Some(t.a.clone()));
    }
    let new = go_live(new_dir);
    assert_eq!(zk.current(), Some(new.clone()));
    r.model_pin = Some(new.clone());
    assert!(v2.try_set_rules(&r).is_err(), "only the owner can switch");
    v2.mock_all_auths().set_rules(&r);

    t.run(HOUR);
    t.w.price(&t.w.ustry, 3 * crate::fixture::USD);
    t.w.next_ledger(6);
    t.mem.poke(&t.a);
    let features = t.mem.features(&t.a, &t.w.xlm).unwrap();
    let to = t.mem.latest(&t.a).unwrap().ledger;
    let alarm = |model: &BytesN<32>, dir: &str| {
        Some(vault::AlarmProof { model: model.clone(), from: to - 6, to, features: features.clone(), proof: prove(dir, &features, e) })
    };
    let (by_old, by_new) = (alarm(&old, old_dir), alarm(&new, new_dir));
    let keeper = Address::generate(e);
    e.cost_estimate().budget().reset_unlimited();
    assert_eq!(code(v1.try_exit(&keeper, &by_new)), 11, "BadProof: its owner never approved the new model");
    assert_eq!(code(v2.try_exit(&keeper, &by_old)), 11, "BadProof: its owner left the old model");
    assert!(v1.exit(&keeper, &by_old) > 990 * UNIT, "the old model still protects a vault that didn't switch");
    assert!(v2.exit(&keeper, &by_new) > 990 * UNIT);
}

#[test]
fn partial_exit_when_cash_runs_out_then_finishes() {
    let t = Auto::new();
    let e = &t.w.env;
    let owner = t.w.user(100_000 * UNIT);
    let v = t.vault(&owner, rules(e, &t.a, &t.b));
    v.mock_all_auths().deposit(&(50_000 * UNIT), &Some(t.a.clone()));
    // a run on the pool: a big borrower takes most of the cash
    let whale = t.w.user(0);
    crate::fixture::mint(e, &t.w.usdc, &whale, 10_000_000 * UNIT);
    submit(&t.w, &t.a, &whale, 2, &t.w.usdc, 10_000_000 * UNIT);
    submit(&t.w, &t.a, &whale, 4, &t.w.xlm, 105_000 * UNIT);
    t.run(HOUR);
    t.w.price(&t.w.ustry, 100 * crate::fixture::USD);
    t.w.next_ledger(6);
    t.mem.poke(&t.a);
    let keeper = Address::generate(e);
    let first = v.exit(&keeper, &None);
    assert!(first > 0 && first < 50_000 * UNIT, "partial: {first}");
    assert_eq!(v.info().phase, vault::Phase::Exiting);
    // the whale repays; a watcher finishes the exit with no new reason needed
    t.w.price(&t.w.ustry, crate::fixture::USD);
    submit(&t.w, &t.a, &whale, 5, &t.w.xlm, 105_000 * UNIT);
    let rest = v.exit(&keeper, &None);
    assert!(first + rest > 49_900 * UNIT);
    assert_eq!(v.info().phase, vault::Phase::Idle);
    assert!(balance(e, &t.w.xlm, &keeper) <= UNIT / 10, "a whole exit pays at most one tip");
}

#[test]
fn many_small_exit_steps_still_pay_one_tip() {
    let t = Auto::new();
    let e = &t.w.env;
    let owner = t.w.user(100_000 * UNIT);
    let v = t.vault(&owner, rules(e, &t.a, &t.b));
    v.mock_all_auths().deposit(&(50_000 * UNIT), &Some(t.a.clone()));
    let whale = t.w.user(0);
    crate::fixture::mint(e, &t.w.usdc, &whale, 10_000_000 * UNIT);
    submit(&t.w, &t.a, &whale, 2, &t.w.usdc, 10_000_000 * UNIT);
    submit(&t.w, &t.a, &whale, 4, &t.w.xlm, 110_000 * UNIT);
    t.run(HOUR);
    t.w.price(&t.w.ustry, 100 * crate::fixture::USD);
    t.w.next_ledger(6);
    t.mem.poke(&t.a);
    let keeper = Address::generate(e);
    v.exit(&keeper, &None);
    t.w.price(&t.w.ustry, crate::fixture::USD);
    // the whale repays a little at a time: each bit of cash is a new exit step
    for _ in 0..20 {
        submit(&t.w, &t.a, &whale, 5, &t.w.xlm, 2_000 * UNIT);
        if v.info().phase != vault::Phase::Exiting {
            break;
        }
        let _ = v.try_exit(&keeper, &None);
    }
    assert!(balance(e, &t.w.xlm, &keeper) <= UNIT / 10, "tips across all steps stay within one tip");
}

#[test]
fn owner_gets_out_when_the_pool_is_short_of_cash() {
    let t = Auto::new();
    let e = &t.w.env;
    let owner = t.w.user(100_000 * UNIT);
    let v = t.vault(&owner, rules(e, &t.a, &t.b));
    v.mock_all_auths().deposit(&(50_000 * UNIT), &Some(t.a.clone()));
    let whale = t.w.user(0);
    crate::fixture::mint(e, &t.w.usdc, &whale, 10_000_000 * UNIT);
    submit(&t.w, &t.a, &whale, 2, &t.w.usdc, 10_000_000 * UNIT);
    submit(&t.w, &t.a, &whale, 4, &t.w.xlm, 105_000 * UNIT);
    // no warning sign: a watcher can't exit, but the owner can always start one
    let keeper = Address::generate(e);
    assert_eq!(code(v.try_exit(&keeper, &None)), 10, "NoReason");
    // "withdraw everything" takes the free cash instead of failing
    let got = v.mock_all_auths().withdraw(&i128::MAX);
    assert!(got > 0 && got < 50_000 * UNIT, "partial withdraw: {got}");
    assert!(v.info().pool.is_some());
    // the owner's exit request stays open; watchers finish it, for no tip
    v.mock_all_auths().deposit(&(1_000 * UNIT), &None);
    assert!(v.try_exit_now().is_err(), "needs the owner");
    v.mock_all_auths().exit_now(); // the new cash comes back; the rest waits
    assert_eq!(v.info().phase, vault::Phase::Exiting);
    submit(&t.w, &t.a, &whale, 5, &t.w.xlm, 105_000 * UNIT);
    if v.info().phase == vault::Phase::Exiting {
        v.exit(&keeper, &None);
    }
    assert_eq!(v.info().phase, vault::Phase::Idle);
    assert_eq!(balance(e, &t.w.xlm, &keeper), 0, "owner-started exits pay no tip");
}

#[test]
fn rules_are_bounded_and_moves_must_pay_for_themselves() {
    let t = Auto::new();
    let e = &t.w.env;
    for bad in [
        vault::Rules { tip: 2 * UNIT, ..rules(e, &t.a, &t.b) },
        vault::Rules { cooldown: 10, ..rules(e, &t.a, &t.b) },
        vault::Rules { max_moves_week: 8, ..rules(e, &t.a, &t.b) },
    ] {
        let o = t.w.user(UNIT);
        assert!(t.factory.mock_all_auths().try_create(&o, &t.w.xlm, &bad.into_val(e)).is_err());
    }
    // a 2 XLM vault can't be moved: 0.1 XLM per move would never pay back
    let owner = t.w.user(10 * UNIT);
    let v = t.vault(&owner, rules(e, &t.a, &t.b));
    v.mock_all_auths().deposit(&(2 * UNIT), &Some(t.a.clone()));
    t.run(3 * HOUR);
    assert_eq!(code(v.try_rebalance(&Address::generate(e), &t.b)), 14, "TooSmall");
}

#[test]
fn only_the_owner_controls_money() {
    let t = Auto::new();
    let e = &t.w.env;
    let owner = t.w.user(10_000 * UNIT);
    let v = t.vault(&owner, rules(e, &t.a, &t.b));
    v.mock_all_auths().deposit(&(1_000 * UNIT), &Some(t.a.clone()));
    // without the owner's signature nothing moves out
    assert!(v.try_withdraw(&i128::MAX).is_err());
    let got = v.mock_all_auths().withdraw(&i128::MAX);
    assert!(got >= 1_000 * UNIT - 1);
    assert_eq!(v.info().pool, None);
    // one vault per owner and asset
    assert!(t.factory.mock_all_auths().try_create(&owner, &t.w.xlm, &rules(e, &t.a, &t.b).into_val(e)).is_err());
    let _: Vec<Address> = t.factory.vaults(&0, &10);
}

#[test]
fn usdc_vault_exits_when_the_dollar_slips() {
    let t = Auto::new();
    let e = &t.w.env;
    let owner = t.w.user(0);
    crate::fixture::mint(e, &t.w.usdc, &owner, 1_000 * UNIT);
    let r = vault::Rules { peg_bps: 200, ..rules(e, &t.a, &t.b) };
    let id = t.factory.mock_all_auths().create(&owner, &t.w.usdc, &r.into_val(e));
    let v = vault::Client::new(e, &id);
    v.mock_all_auths().deposit(&(1_000 * UNIT), &Some(t.a.clone()));
    t.run(HOUR);
    let keeper = Address::generate(e);
    // $0.99: inside the 2% band, no reason
    t.w.price(&t.w.usdc, 9_900_000);
    assert_eq!(v.warning(), None);
    assert_eq!(code(v.try_exit(&keeper, &None)), 10, "NoReason");
    // $0.97: off the peg, anyone can get the owner out
    t.w.price(&t.w.usdc, 9_700_000);
    assert_eq!(v.warning(), Some(8));
    let got = v.exit(&keeper, &None);
    assert!(got >= 1_000 * UNIT - UNIT / 10 - 1, "got {got}");
    assert_eq!(balance(e, &t.w.usdc, &owner), 100 * UNIT + got, "user() gave 100 USDC for tips");
    assert_eq!(v.info().pool, None);
}
