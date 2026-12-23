//! A small random forest on integer features, shaped for the alarm circuit:
//! complete depth-4 trees, integer thresholds, leaf value = 1000 × attack share.
//! The alarm threshold is set just above the highest score any normal sample got,
//! so the training normals produce zero alarms. The seed is secret: with it the
//! model is reproducible; without it the exact weights can't be rebuilt.
use crate::circuit::Model;
use crate::ModelJson;
use hatch_model::{Tree, DEPTH, FEATURE_OFFSET, LEAVES, NODES, N_FEATURES};
use rand::{seq::SliceRandom, Rng, SeedableRng};
use rand_chacha::ChaCha20Rng;
use serde::{Deserialize, Serialize};
use std::fs;

pub const TREES: usize = 64;
/// features tried at each split
pub const MTRY: usize = 5;
fn knob(name: &str, default: usize) -> usize {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}
const NEVER: i64 = FEATURE_OFFSET; // no feature reaches this: "always go left"

#[derive(Deserialize)]
struct Data {
    normal: Vec<Vec<i64>>,
    attack: Vec<Vec<i64>>,
}

#[derive(Serialize)]
struct Report {
    trees: usize,
    threshold: u64,
    train_normal: usize,
    train_attack: usize,
    test_normal: usize,
    test_attack: usize,
    test_false_alarms: usize,
    test_attacks_caught: usize,
    max_normal_score: u64,
}

type S = ([i64; N_FEATURES], bool);

fn gini(p: usize, n: usize) -> f64 {
    if n == 0 {
        return 0.0;
    }
    let q = p as f64 / n as f64;
    2.0 * q * (1.0 - q) * n as f64
}

fn leaf_value(s: &[&S]) -> u32 {
    if s.is_empty() {
        return 0;
    }
    let p = s.iter().filter(|x| x.1).count();
    (1000 * p / s.len()) as u32
}

fn build(k: usize, depth: usize, s: Vec<&S>, t: &mut Tree, rng: &mut ChaCha20Rng) {
    if depth == DEPTH {
        t.leaf[k - NODES] = leaf_value(&s);
        return;
    }
    let pos = s.iter().filter(|x| x.1).count();
    let mut best: Option<(f64, usize, i64)> = None;
    if pos > 0 && pos < s.len() {
        let mut feats: Vec<usize> = (0..N_FEATURES).collect();
        feats.shuffle(rng);
        for &f in feats.iter().take(knob("HATCH_MTRY", MTRY)) {
            let mut vals: Vec<i64> = s.iter().map(|x| x.0[f]).collect();
            vals.sort_unstable();
            vals.dedup();
            let step = (vals.len() / 32).max(1);
            for &th in vals.iter().skip(1).step_by(step) {
                let (mut lp, mut ln, mut rp, mut rn) = (0, 0, 0, 0);
                for x in &s {
                    if x.0[f] >= th {
                        rn += 1;
                        rp += x.1 as usize;
                    } else {
                        ln += 1;
                        lp += x.1 as usize;
                    }
                }
                if ln == 0 || rn == 0 {
                    continue;
                }
                let g = gini(lp, ln) + gini(rp, rn);
                if best.map_or(true, |b| g < b.0) {
                    best = Some((g, f, th));
                }
            }
        }
    }
    let (f, th) = match best {
        Some((_, f, th)) => (f, th),
        None => (0, NEVER),
    };
    t.feature[k] = f as u8;
    t.threshold[k] = th;
    let (r, l): (Vec<&S>, Vec<&S>) = s.iter().partition(|x| x.0[f] >= th);
    let r = if th == NEVER { l.clone() } else { r };
    build(2 * k + 1, depth + 1, l, t, rng);
    build(2 * k + 2, depth + 1, r, t, rng);
}

pub fn fit(train: &[S], seed: u64) -> Model {
    let mut rng = ChaCha20Rng::seed_from_u64(seed);
    let mut trees = Vec::new();
    for _ in 0..knob("HATCH_TREES", TREES) {
        let boot: Vec<&S> = (0..train.len()).map(|_| &train[rng.gen_range(0..train.len())]).collect();
        let mut t = Tree { feature: [0; NODES], threshold: [NEVER; NODES], leaf: [0; LEAVES] };
        build(0, 0, boot, &mut t, &mut rng);
        trees.push(t);
    }
    let max_normal =
        train.iter().filter(|x| !x.1).map(|x| hatch_model::score(&trees, &x.0)).max().unwrap_or(0);
    Model { trees, threshold: max_normal + 1 }
}

pub fn run(data: &str, model_out: &str, report_out: &str, seed: u64) {
    let d: Data = serde_json::from_str(&fs::read_to_string(data).expect("data file")).expect("data json");
    let conv = |v: &Vec<i64>, a: bool| -> S { (v.clone().try_into().expect("8 features"), a) };
    let mut all: Vec<S> = d.normal.iter().map(|v| conv(v, false)).chain(d.attack.iter().map(|v| conv(v, true))).collect();
    let mut rng = ChaCha20Rng::seed_from_u64(seed ^ 0x5eed);
    all.shuffle(&mut rng);
    let cut = all.len() * 4 / 5;
    let (train, test) = all.split_at(cut);
    let m = fit(train, seed);
    let score = |x: &S| hatch_model::score(&m.trees, &x.0);
    let rep = Report {
        trees: m.trees.len(),
        threshold: m.threshold,
        train_normal: train.iter().filter(|x| !x.1).count(),
        train_attack: train.iter().filter(|x| x.1).count(),
        test_normal: test.iter().filter(|x| !x.1).count(),
        test_attack: test.iter().filter(|x| x.1).count(),
        test_false_alarms: test.iter().filter(|x| !x.1 && score(x) >= m.threshold).count(),
        test_attacks_caught: test.iter().filter(|x| x.1 && score(x) >= m.threshold).count(),
        max_normal_score: m.threshold - 1,
    };
    let mut top: Vec<(u64, &S)> = train.iter().filter(|x| !x.1).map(|x| (score(x), x)).collect();
    top.sort_by(|a, b| b.0.cmp(&a.0));
    for (sc, x) in top.iter().take(8) {
        eprintln!("top normal score {sc}: {:?}", x.0);
    }
    fs::write(model_out, serde_json::to_string_pretty(&ModelJson::from_model(&m)).unwrap()).unwrap();
    fs::write(report_out, serde_json::to_string_pretty(&rep).unwrap()).unwrap();
    println!("{}", serde_json::to_string_pretty(&rep).unwrap());
}
