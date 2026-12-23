//! hatch-zk: model training, Groth16 setup and alarm proofs for Hatch Autopilot.
//!
//!   hatch-zk selftest <dir>                      tiny model end to end, writes test fixtures
//!   hatch-zk setup <model.json> <dir>            proving key (secret) + verifying key (public)
//!   hatch-zk score <model.json> <x0,..,x7>       print score and whether it alarms
//!   hatch-zk prove <model.json> <dir> <x0,..>    alarm proof as JSON on stdout
//!   hatch-zk dataset <history.json> <data.json> <seed>        training data from mainnet history
//!   hatch-zk train <data.json> <model.json> <report.json> <seed>
mod circuit;
mod dataset;
mod train;

use ark_bn254::{Bn254, Fr, G1Affine, G2Affine};
use ark_ec::AffineRepr;
use ark_groth16::{Groth16, PreparedVerifyingKey, Proof, ProvingKey, VerifyingKey};
use ark_serialize::{CanonicalDeserialize, CanonicalSerialize};
use ark_snark::SNARK;
use circuit::{encode, fq_be, AlarmCircuit, Model};
use hatch_model::{Tree, LEAVES, NODES, N_FEATURES};
use rand::SeedableRng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;

#[derive(Serialize, Deserialize, Clone)]
pub struct TreeJson {
    pub feature: Vec<u8>,
    pub threshold: Vec<i64>,
    pub leaf: Vec<u32>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct ModelJson {
    pub trees: Vec<TreeJson>,
    pub threshold: u64,
}

impl ModelJson {
    pub fn to_model(&self) -> Model {
        let trees = self
            .trees
            .iter()
            .map(|t| Tree {
                feature: t.feature.clone().try_into().expect("15 features"),
                threshold: t.threshold.clone().try_into().expect("15 thresholds"),
                leaf: t.leaf.clone().try_into().expect("16 leaves"),
            })
            .collect();
        Model { trees, threshold: self.threshold }
    }
    pub fn from_model(m: &Model) -> Self {
        ModelJson {
            trees: m
                .trees
                .iter()
                .map(|t| TreeJson { feature: t.feature.to_vec(), threshold: t.threshold.to_vec(), leaf: t.leaf.to_vec() })
                .collect(),
            threshold: m.threshold,
        }
    }
}

fn g1(p: &G1Affine) -> Vec<u8> {
    if p.is_zero() {
        return vec![0; 64];
    }
    [fq_be(p.x), fq_be(p.y)].concat()
}
fn g2(p: &G2Affine) -> Vec<u8> {
    if p.is_zero() {
        return vec![0; 128];
    }
    [fq_be(p.x.c1), fq_be(p.x.c0), fq_be(p.y.c1), fq_be(p.y.c0)].concat()
}

#[derive(Serialize)]
struct VkJson {
    model_hash: String,
    alpha: String,
    beta: String,
    gamma: String,
    delta: String,
    ic: Vec<String>,
}

#[derive(Serialize)]
pub struct ProofJson {
    pub features: Vec<i64>,
    pub a: String,
    pub b: String,
    pub c: String,
}

fn vk_json(vk: &VerifyingKey<Bn254>) -> VkJson {
    let (alpha, beta, gamma, delta) = (g1(&vk.alpha_g1), g2(&vk.beta_g2), g2(&vk.gamma_g2), g2(&vk.delta_g2));
    let ic: Vec<Vec<u8>> = vk.gamma_abc_g1.iter().map(g1).collect();
    // model_hash = sha256(alpha‖beta‖gamma‖delta‖ic₀‖…), as hatch_zk computes it
    let mut h = Sha256::new();
    for part in [&alpha, &beta, &gamma, &delta] {
        h.update(part);
    }
    for p in &ic {
        h.update(p);
    }
    VkJson {
        model_hash: hex::encode(h.finalize()),
        alpha: hex::encode(alpha),
        beta: hex::encode(beta),
        gamma: hex::encode(gamma),
        delta: hex::encode(delta),
        ic: ic.iter().map(hex::encode).collect(),
    }
}

fn setup(model: &Model, dir: &str) -> (ProvingKey<Bn254>, VerifyingKey<Bn254>) {
    let mut rng = rand_chacha::ChaCha20Rng::from_entropy();
    let (pk, vk) = Groth16::<Bn254>::circuit_specific_setup(AlarmCircuit { model: model.clone(), x: None }, &mut rng)
        .expect("setup");
    fs::create_dir_all(dir).unwrap();
    let mut bytes = Vec::new();
    pk.serialize_compressed(&mut bytes).unwrap();
    fs::write(format!("{dir}/pk.bin"), bytes).unwrap();
    fs::write(format!("{dir}/vk.json"), serde_json::to_string_pretty(&vk_json(&vk)).unwrap()).unwrap();
    (pk, vk)
}

pub fn prove(model: &Model, pk: &ProvingKey<Bn254>, x: [i64; N_FEATURES]) -> Result<(ProofJson, Proof<Bn254>), String> {
    let s = hatch_model::score(&model.trees, &x);
    if s < model.threshold {
        return Err(format!("no alarm: score {s} < threshold {}", model.threshold));
    }
    let mut rng = rand_chacha::ChaCha20Rng::from_entropy();
    let proof = Groth16::<Bn254>::prove(pk, AlarmCircuit { model: model.clone(), x: Some(x) }, &mut rng)
        .map_err(|e| e.to_string())?;
    let pj = ProofJson { features: x.to_vec(), a: hex::encode(g1(&proof.a)), b: hex::encode(g2(&proof.b)), c: hex::encode(g1(&proof.c)) };
    Ok((pj, proof))
}

fn parse_x(s: &str) -> [i64; N_FEATURES] {
    let v: Vec<i64> = s.split(',').map(|p| p.trim().parse().expect("integer feature")).collect();
    v.try_into().expect("8 features")
}

fn load_model(p: &str) -> Model {
    serde_json::from_str::<ModelJson>(&fs::read_to_string(p).expect("model file")).expect("model json").to_model()
}

fn load_pk(dir: &str) -> ProvingKey<Bn254> {
    ProvingKey::deserialize_compressed(&fs::read(format!("{dir}/pk.bin")).expect("pk.bin")[..]).expect("pk")
}

/// A tiny hand-made model: alarm when any price moved ≥ 50% since the last snapshot.
fn tiny_model() -> Model {
    let mut feature = [0u8; NODES];
    let mut threshold = [i64::MAX >> 24; NODES]; // never true
    let mut leaf = [0u32; LEAVES];
    feature[0] = 1;
    threshold[0] = 5_000;
    // right subtree of the root covers leaves 8..16: make every one of them 1000
    for l in leaf.iter_mut().skip(LEAVES / 2) {
        *l = 1000;
    }
    // other nodes: compare feature 0 (dt) against an unreachable bound
    for f in feature.iter_mut().skip(1) {
        *f = 0;
    }
    threshold[0] = 5_000;
    Model { trees: vec![Tree { feature, threshold, leaf }], threshold: 1000 }
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    match a.get(1).map(|s| s.as_str()) {
        Some("selftest") => {
            let dir = &a[2];
            let model = tiny_model();
            fs::create_dir_all(dir).unwrap();
            fs::write(format!("{dir}/model.json"), serde_json::to_string_pretty(&ModelJson::from_model(&model)).unwrap()).unwrap();
            let t = std::time::Instant::now();
            let (pk, vk) = setup(&model, dir);
            eprintln!("setup {:?}", t.elapsed());
            let x = [12, 990_000, 0, 0, 7_000, 0, 0, 0];
            let t = std::time::Instant::now();
            let (pj, proof) = prove(&model, &pk, x).unwrap();
            eprintln!("prove {:?}", t.elapsed());
            let pvk: PreparedVerifyingKey<Bn254> = Groth16::<Bn254>::process_vk(&vk).unwrap();
            let inputs: Vec<Fr> = x.iter().map(|v| encode(*v)).collect();
            assert!(Groth16::<Bn254>::verify_with_processed_vk(&pvk, &inputs, &proof).unwrap());
            fs::write(format!("{dir}/proof.json"), serde_json::to_string_pretty(&pj).unwrap()).unwrap();
            assert!(prove(&model, &pk, [12, 100, 0, 0, 7_000, 0, 0, 0]).is_err());
            eprintln!("ok: proof verified natively; quiet features refuse to prove");
        }
        Some("setup") => {
            setup(&load_model(&a[2]), &a[3]);
        }
        Some("score") => {
            let m = load_model(&a[2]);
            let x = parse_x(&a[3]);
            let s = hatch_model::score(&m.trees, &x);
            println!("{}", serde_json::json!({ "score": s, "threshold": m.threshold, "alarm": s >= m.threshold }));
        }
        Some("prove") => {
            let m = load_model(&a[2]);
            let pk = load_pk(&a[3]);
            match prove(&m, &pk, parse_x(&a[4])) {
                Ok((pj, _)) => println!("{}", serde_json::to_string(&pj).unwrap()),
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(2);
                }
            }
        }
        Some("dataset") => dataset::run(&a[2], &a[3], a[4].parse().expect("seed")),
        Some("train") => train::run(&a[2], &a[3], &a[4], a[5].parse().expect("seed")),
        _ => {
            eprintln!("usage: hatch-zk selftest|setup|score|prove|train …");
            std::process::exit(1);
        }
    }
}
