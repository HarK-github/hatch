//! hatch_guard: run one exit call with on-chain post-conditions.
//! Used for manual exits: if the target runs different code than pinned, or the
//! user receives less than `min_in` / spends more than `max_out`, it all reverts.
#![no_std]
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, token, Address, BytesN, Env,
    Executable, Symbol, Val, Vec,
};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Amount {
    pub token: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Conditions {
    pub wasm_pin: Option<BytesN<32>>,
    pub min_in: Vec<Amount>,
    pub max_out: Vec<Amount>,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    PinMismatch = 1,
    ShortChanged = 2,
    Overspent = 3,
}

#[contract]
pub struct HatchGuard;

#[contractimpl]
impl HatchGuard {
    pub fn execute(e: Env, user: Address, target: Address, func: Symbol, args: Vec<Val>, c: Conditions) -> Val {
        user.require_auth();
        if let Some(pin) = &c.wasm_pin {
            match target.executable() {
                Some(Executable::Wasm(h)) if h == *pin => {}
                _ => panic_with_error!(&e, Error::PinMismatch),
            }
        }
        let in0 = bal(&e, &c.min_in, &user);
        let out0 = bal(&e, &c.max_out, &user);
        let res = e.invoke_contract::<Val>(&target, &func, args);
        let in1 = bal(&e, &c.min_in, &user);
        let out1 = bal(&e, &c.max_out, &user);
        for (i, a) in c.min_in.iter().enumerate() {
            let i = i as u32;
            if in1.get_unchecked(i) - in0.get_unchecked(i) < a.amount {
                panic_with_error!(&e, Error::ShortChanged);
            }
        }
        for (i, a) in c.max_out.iter().enumerate() {
            let i = i as u32;
            if out0.get_unchecked(i) - out1.get_unchecked(i) > a.amount {
                panic_with_error!(&e, Error::Overspent);
            }
        }
        res
    }
}

fn bal(e: &Env, v: &Vec<Amount>, who: &Address) -> Vec<i128> {
    let mut out = Vec::new(e);
    for a in v.iter() {
        out.push_back(token::Client::new(e, &a.token).balance(who));
    }
    out
}
