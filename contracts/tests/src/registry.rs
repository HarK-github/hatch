use crate::fixture::outcome;
use crate::fixture::registry::{Client as HatchRegistryClient, Error, ExitPlan, Pinned, WASM};
use soroban_sdk::{
    testutils::{Address as _, BytesN as _},
    vec, Address, BytesN, Env, String, Symbol, Vec,
};

fn plan(env: &Env, version: u32) -> ExitPlan {
    ExitPlan {
        contracts: vec![env, Pinned { contract: Address::generate(env), wasm: BytesN::random(env) }],
        exits: Vec::new(env),
        app_cid: String::from_str(env, "bafy-test"),
        app_hash: BytesN::random(env),
        version,
    }
}

fn setup<'a>() -> (Env, HatchRegistryClient<'a>, Symbol, Address) {
    let env = Env::default();
    let reg = HatchRegistryClient::new(&env, &env.register(WASM, ()));
    let proto = Symbol::new(&env, "blend");
    let admin = Address::generate(&env);
    reg.mock_all_auths().register(&proto, &admin);
    (env, reg, proto, admin)
}

#[test]
fn admin_publishes_official_and_it_wins() {
    let (env, reg, proto, _admin) = setup();
    let anon = Address::generate(&env);
    reg.mock_all_auths().publish_unofficial(&anon, &proto, &plan(&env, 9));
    assert_eq!(reg.plan(&proto), None, "unofficial never becomes official");
    reg.mock_all_auths().publish(&proto, &plan(&env, 1));
    assert_eq!(reg.plan(&proto).unwrap().version, 1);
    assert_eq!(reg.unofficial(&proto, &anon).unwrap().version, 9);
    assert_eq!(reg.authors(&proto), vec![&env, anon]);
}

#[test]
fn register_twice_fails() {
    let (env, reg, proto, _admin) = setup();
    let r = reg.mock_all_auths().try_register(&proto, &Address::generate(&env));
    assert_eq!(outcome(r), Err(Some(Error::Exists as u32)));
}

#[test]
fn only_admin_or_watcher_sets_status() {
    let (env, reg, proto, admin) = setup();
    let note = String::from_str(&env, "x");
    let stranger = Address::generate(&env);
    let r = reg.mock_all_auths().try_set_status(&proto, &stranger, &2, &note);
    assert_eq!(outcome(r), Err(Some(Error::NotAllowed as u32)));

    let watcher = Address::generate(&env);
    reg.mock_all_auths().set_watcher(&proto, &Some(watcher.clone()));
    reg.mock_all_auths().set_status(&proto, &watcher, &2, &note);
    assert_eq!(reg.status(&proto), 2);
    reg.mock_all_auths().set_status(&proto, &admin, &0, &note);
    assert_eq!(reg.status(&proto), 0);

    reg.mock_all_auths().set_watcher(&proto, &None); // revoked
    let r = reg.mock_all_auths().try_set_status(&proto, &watcher, &2, &note);
    assert_eq!(outcome(r), Err(Some(Error::NotAllowed as u32)));

    let r = reg.mock_all_auths().try_set_status(&proto, &admin, &3, &note);
    assert_eq!(outcome(r), Err(Some(Error::BadStatus as u32)));
}

#[test]
fn watcher_cannot_publish() {
    let (env, reg, proto, _admin) = setup();
    let watcher = Address::generate(&env);
    reg.mock_all_auths().set_watcher(&proto, &Some(watcher.clone()));
    // publish requires the admin's auth; with only the watcher authorized it fails
    env.mock_auths(&[soroban_sdk::testutils::MockAuth {
        address: &watcher,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &reg.address,
            fn_name: "publish",
            args: soroban_sdk::IntoVal::into_val(&(proto.clone(), plan(&env, 2)), &env),
            sub_invokes: &[],
        },
    }]);
    assert!(reg.try_publish(&proto, &plan(&env, 2)).is_err());
}
