//! hatch_shield on a real OpenZeppelin smart wallet (wallet/, stellar-accounts 0.8) and a
//! real Blend V2 pool, with real authorization: the wallet's own __check_auth runs the policy.
use crate::fixture::{balance, World, UNIT};
use soroban_sdk::{
    contracttype,
    testutils::Address as _,
    vec,
    xdr::{
        ContractId, Hash, InvokeContractArgs, ScAddress, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, VecM,
    },
    Address, Bytes, Env, IntoVal, Map, String, TryFromVal, Val, Vec,
};

pub mod wallet {
    soroban_sdk::contractimport!(file = "../../wallet/target/wasm32v1-none/release/hatch_wallet.wasm");
}
pub mod shield {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/hatch_shield.wasm");
}
use crate::autopilot::memory;

/// stellar-accounts' AuthPayload: no signers, one rule id per context.
#[contracttype]
#[derive(Clone)]
pub struct AuthPayload {
    pub signers: Map<wallet::Signer, Bytes>,
    pub context_rule_ids: Vec<u32>,
}

fn sc<T: IntoVal<Env, Val>>(e: &Env, v: T) -> ScVal {
    ScVal::try_from_val(e, &v.into_val(e)).unwrap()
}

fn sc_addr(a: &Address) -> ScAddress {
    match ScVal::try_from(a).unwrap() {
        ScVal::Address(x) => x,
        _ => unreachable!(),
    }
}

/// Anyone (here: a stranger) asks the pool to send `wallet`'s supply back to `wallet`,
/// authorized only by the wallet's shield rule.
fn withdraw_as_stranger(w: &World, wallet: &Address, rule: u32, reqs: Vec<crate::fixture::pool::Request>, nonce: i64) -> bool {
    let e = &w.env;
    let args: Vec<Val> = (wallet.clone(), wallet.clone(), wallet.clone(), reqs.clone()).into_val(e);
    let sc_args: std::vec::Vec<ScVal> = args.iter().map(|v| ScVal::try_from_val(e, &v).unwrap()).collect();
    let pool_id = match sc_addr(&w.pool.address) {
        ScAddress::Contract(ContractId(Hash(h))) => h,
        _ => unreachable!(),
    };
    let entry = SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: sc_addr(wallet),
            nonce,
            signature_expiration_ledger: e.ledger().sequence() + 100,
            signature: sc(e, AuthPayload { signers: Map::new(e), context_rule_ids: vec![e, rule] }),
        }),
        root_invocation: SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: ScAddress::Contract(ContractId(Hash(pool_id))),
                function_name: "submit".try_into().unwrap(),
                args: VecM::try_from(sc_args).unwrap(),
            }),
            sub_invocations: VecM::default(),
        },
    };
    e.set_auths(&[entry]);
    let r = w.pool.try_submit(wallet, wallet, wallet, &reqs);
    r.is_ok()
}

#[test]
fn shield_lets_anyone_bring_money_home_only_on_a_warning_sign() {
    let w = World::new();
    let e = &w.env;
    let mem = memory::Client::new(e, &e.register(memory::WASM, ()));
    let sh = shield::Client::new(e, &e.register(shield::WASM, (mem.address.clone(),)));
    let owner = Address::generate(e);
    let wal = wallet::Client::new(e, &e.register(wallet::WASM, (owner.clone(),)));

    // the owner already has 1,000 XLM in the Blend pool, from the smart wallet
    crate::fixture::mint(e, &w.xlm, &wal.address, 1_000 * UNIT);
    w.pool.mock_all_auths().submit(&wal.address, &wal.address, &wal.address, &vec![e, w.req(0, &w.xlm, 1_000 * UNIT)]);
    // ...and a borrower, so there is something to drain
    let borrower = w.user(0);
    crate::fixture::mint(e, &w.usdc, &borrower, 10_000 * UNIT);
    w.submit(&borrower, vec![e, w.req(2, &w.usdc, 10_000 * UNIT), w.req(4, &w.xlm, 300 * UNIT)]);

    // the owner adds the shield: a rule with no signer, only for this pool, with the policy
    let params = shield::Params { pool: w.pool.address.clone(), asset: w.xlm.clone(), exit_status: 4, price_jump_bps: 5_000 };
    let mut policies: Map<Address, Val> = Map::new(e);
    policies.set(sh.address.clone(), params.into_val(e));
    let rule = wal.mock_all_auths().add_context_rule(
        &wallet::ContextRuleType::CallContract(w.pool.address.clone()),
        &String::from_str(e, "hatch shield"),
        &None,
        &Vec::new(e),
        &policies,
    );
    assert_eq!(sh.count(), 1);
    assert_eq!(sh.guards(&0, &10), vec![e, (wal.address.clone(), rule.id)]);
    mem.poke(&w.pool.address);
    w.next_ledger(1);

    let all = |t: u32| vec![e, w.req(t, &w.xlm, 600 * UNIT)]; // what the pool has free (300 of 1,000 is lent out)
    // calm pool: a stranger can't withdraw for the wallet
    assert_eq!(sh.warning(&wal.address, &rule.id), None);
    assert!(!withdraw_as_stranger(&w, &wal.address, rule.id, all(1), 1));
    assert!(sh.try_arm(&wal.address, &rule.id).is_err(), "nothing to arm on");

    // the pool's XLM price is faked 10x
    w.price(&w.xlm.clone(), crate::fixture::XLM_PRICE * 10);
    assert_eq!(sh.warning(&wal.address, &rule.id), Some(2));
    // nobody armed it yet: refused
    assert!(!withdraw_as_stranger(&w, &wal.address, rule.id, all(1), 4), "not armed");
    // a stranger arms the guard (it reads the pool); still only withdrawals of the guarded asset to the wallet
    assert_eq!(sh.arm(&wal.address, &rule.id), 2);
    assert!(!withdraw_as_stranger(&w, &wal.address, rule.id, vec![e, w.req(4, &w.xlm, 10 * UNIT)], 2), "borrowing refused");
    assert!(!withdraw_as_stranger(&w, &wal.address, rule.id, vec![e, w.req(1, &w.usdc, UNIT)], 3), "other asset refused");
    // the exit goes through: the money is back in the owner's wallet
    assert!(withdraw_as_stranger(&w, &wal.address, rule.id, all(1), 5));
    let back = balance(e, &w.xlm, &wal.address);
    assert_eq!(back, 600 * UNIT, "back {back}");
    // the arm runs out after ~5 minutes
    w.next_ledger(61);
    w.price(&w.xlm.clone(), crate::fixture::XLM_PRICE * 10);
    assert!(!withdraw_as_stranger(&w, &wal.address, rule.id, vec![e, w.req(1, &w.xlm, UNIT)], 6), "arm expired");
}
