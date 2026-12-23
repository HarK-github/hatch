//! hatch_wallet: an OpenZeppelin smart account with one owner key. The owner can add
//! more rules, e.g. a policy-only rule on a Blend pool guarded by hatch_shield.
#![no_std]
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    vec, Address, BytesN, Env, Map, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{
    add_context_rule, do_check_auth, AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType, ExecutionEntryPoint, Signer, SmartAccount,
    SmartAccountError,
};

#[contract]
pub struct HatchWallet;

#[contractimpl]
impl HatchWallet {
    pub fn __constructor(e: Env, owner: Address) {
        let signers = vec![&e, Signer::Delegated(owner)];
        add_context_rule(&e, &ContextRuleType::Default, &String::from_str(&e, "owner"), None, &signers, &Map::new(&e));
    }
}

#[contractimpl]
impl CustomAccountInterface for HatchWallet {
    type Error = SmartAccountError;
    type Signature = AuthPayload;

    fn __check_auth(e: Env, payload: Hash<32>, signatures: AuthPayload, contexts: Vec<Context>) -> Result<(), SmartAccountError> {
        do_check_auth(&e, &payload, &signatures, &contexts)
    }
}

#[contractimpl(contracttrait)]
impl SmartAccount for HatchWallet {}

#[contractimpl(contracttrait)]
impl ExecutionEntryPoint for HatchWallet {}
