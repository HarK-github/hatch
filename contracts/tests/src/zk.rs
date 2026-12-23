//! hatch_zk verifies real Groth16 proofs from `hatch-zk` and rejects tampered ones.
//! Fixtures: `zk/target/release/hatch-zk selftest zk/fixtures/selftest`.
use soroban_sdk::{testutils::Address as _, Address, BytesN, Env, Vec};

pub mod zkc {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/hatch_zk.wasm");
}

fn hexb<const N: usize>(e: &Env, s: &str) -> BytesN<N> {
    let v: std::vec::Vec<u8> = (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect();
    BytesN::from_array(e, &v.try_into().unwrap())
}

pub fn load_vk(e: &Env, dir: &str) -> (zkc::Vk, String) {
    let j: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(format!("{dir}/vk.json")).unwrap()).unwrap();
    let s = |k: &str| j[k].as_str().unwrap().to_string();
    let mut ic = Vec::new(e);
    for p in j["ic"].as_array().unwrap() {
        ic.push_back(hexb::<64>(e, p.as_str().unwrap()));
    }
    (
        zkc::Vk { alpha: hexb(e, &s("alpha")), beta: hexb(e, &s("beta")), gamma: hexb(e, &s("gamma")), delta: hexb(e, &s("delta")), ic },
        s("model_hash"),
    )
}

pub fn load_proof(e: &Env, path: &str) -> (Vec<i64>, zkc::Proof) {
    let j: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let mut f = Vec::new(e);
    for x in j["features"].as_array().unwrap() {
        f.push_back(x.as_i64().unwrap());
    }
    let s = |k: &str| j[k].as_str().unwrap().to_string();
    (f, zkc::Proof { a: hexb(e, &s("a")), b: hexb(e, &s("b")), c: hexb(e, &s("c")) })
}

pub fn deploy(e: &Env, dir: &str) -> (Address, BytesN<32>) {
    let admin = Address::generate(e);
    let id = e.register(zkc::WASM, (admin, 0u32));
    let c = zkc::Client::new(e, &id);
    let (vk, hash_hex) = load_vk(e, dir);
    let hash = c.mock_all_auths().propose(&vk);
    assert_eq!(hash, hexb::<32>(e, &hash_hex), "on-chain model hash matches the prover's");
    c.activate();
    (id, hash)
}

const DIR: &str = "../../zk/fixtures/selftest";

#[test]
fn verifies_real_proof_and_rejects_tampering() {
    let e = Env::default();
    let (id, hash) = deploy(&e, DIR);
    let c = zkc::Client::new(&e, &id);
    let (f, p) = load_proof(&e, &format!("{DIR}/proof.json"));

    e.cost_estimate().budget().reset_default();
    assert!(c.verify(&hash, &f, &p));
    let cpu = e.cost_estimate().budget().cpu_instruction_cost();
    let mem = e.cost_estimate().budget().memory_bytes_cost();
    std::println!("verify: {cpu} cpu instructions, {mem} bytes");
    assert!(cpu < 100_000_000, "fits a transaction's 100M instruction limit");

    // a different feature vector: same proof must fail
    let mut f2 = f.clone();
    f2.set(1, f.get(1).unwrap() - 1);
    e.cost_estimate().budget().reset_unlimited();
    assert!(!c.verify(&hash, &f2, &p));
    // an unknown model
    assert!(!c.verify(&BytesN::from_array(&e, &[7; 32]), &f, &p));
    // out-of-range feature
    let mut f3 = f.clone();
    f3.set(0, i64::MAX);
    assert!(!c.verify(&hash, &f3, &p));
}

#[test]
fn new_model_waits_for_delay() {
    let e = Env::default();
    let admin = Address::generate(&e);
    let id = e.register(zkc::WASM, (admin, 100u32));
    let c = zkc::Client::new(&e, &id);
    let (vk, _) = load_vk(&e, DIR);
    c.mock_all_auths().propose(&vk);
    assert!(c.try_activate().is_err());
    assert_eq!(c.current(), None);
}
