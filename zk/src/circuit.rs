//! The alarm circuit: "the committed tree ensemble, run on these public features,
//! scores at least the committed threshold". The model is baked into the circuit
//! as constants, so the verifying key is the model commitment; the weights are
//! never public.
use ark_bn254::Fr;
use ark_ff::{AdditiveGroup, BigInteger, PrimeField};
use ark_r1cs_std::{R1CSVar, alloc::AllocVar, boolean::Boolean, eq::EqGadget, fields::fp::FpVar, fields::FieldVar};
use ark_relations::r1cs::{ConstraintSynthesizer, ConstraintSystemRef, SynthesisError};
use hatch_model::{Tree, DEPTH, FEATURE_OFFSET, LEAVES, NODES, N_FEATURES};

/// Encoded features are < 2^41 (|x| < 2^39, offset 2^40).
const X_BITS: usize = 41;
/// Score bound: leaves are u32, at most 64 trees → < 2^38.
const S_BITS: usize = 40;

#[derive(Clone)]
pub struct Model {
    pub trees: Vec<Tree>,
    pub threshold: u64,
}

#[derive(Clone)]
pub struct AlarmCircuit {
    pub model: Model,
    /// None during setup.
    pub x: Option<[i64; N_FEATURES]>,
}

pub fn encode(x: i64) -> Fr {
    Fr::from((x + FEATURE_OFFSET) as u64)
}

/// Allocate `bits` boolean witnesses for `v` and enforce Σ bᵢ2ⁱ = var.
fn decompose(var: &FpVar<Fr>, v: Option<u128>, bits: usize) -> Result<Vec<Boolean<Fr>>, SynthesisError> {
    let cs = var.cs();
    let mut out = Vec::with_capacity(bits);
    let mut acc = FpVar::<Fr>::zero();
    let mut pow = Fr::from(1u64);
    for i in 0..bits {
        let b = Boolean::new_witness(cs.clone(), || {
            v.map(|v| (v >> i) & 1 == 1).ok_or(SynthesisError::AssignmentMissing)
        })?;
        acc += FpVar::from(b.clone()) * pow;
        pow.double_in_place();
        out.push(b);
    }
    acc.enforce_equal(var)?;
    Ok(out)
}

/// x ≥ t for an encoded feature x (< 2^41) and a constant threshold t.
fn ge_const(x: &FpVar<Fr>, xv: Option<i64>, t: i64) -> Result<Boolean<Fr>, SynthesisError> {
    // y = x_enc - t_enc + 2^41 ∈ [0, 2^42); bit 41 set ⇔ x ≥ t
    let t_enc = (t.clamp(-FEATURE_OFFSET, FEATURE_OFFSET) + FEATURE_OFFSET) as u128;
    let shift = 1u128 << X_BITS;
    let y = x.clone() - FpVar::constant(Fr::from(t_enc)) + FpVar::constant(Fr::from(shift));
    let yv = xv.map(|v| (v + FEATURE_OFFSET) as u128 + shift - t_enc);
    let bits = decompose(&y, yv, X_BITS + 1)?;
    Ok(bits[X_BITS].clone())
}

impl ConstraintSynthesizer<Fr> for AlarmCircuit {
    fn generate_constraints(self, cs: ConstraintSystemRef<Fr>) -> Result<(), SynthesisError> {
        let mut xs = Vec::with_capacity(N_FEATURES);
        for i in 0..N_FEATURES {
            let v = self.x.map(|x| x[i]);
            let var = FpVar::new_input(cs.clone(), || v.map(encode).ok_or(SynthesisError::AssignmentMissing))?;
            // range check: encoded feature < 2^41
            decompose(&var, v.map(|v| (v + FEATURE_OFFSET) as u128), X_BITS)?;
            xs.push(var);
        }
        let mut score = FpVar::<Fr>::zero();
        let mut score_v: u128 = 0;
        for t in &self.model.trees {
            // node decisions
            let mut go: Vec<Boolean<Fr>> = Vec::with_capacity(NODES);
            for k in 0..NODES {
                let f = t.feature[k] as usize;
                go.push(ge_const(&xs[f], self.x.map(|x| x[f]), t.threshold[k])?);
            }
            // path indicators, level by level
            let mut ind: Vec<FpVar<Fr>> = vec![FpVar::one()];
            let mut first = 0usize;
            for _ in 0..DEPTH {
                let mut next = Vec::with_capacity(ind.len() * 2);
                for (j, p) in ind.iter().enumerate() {
                    let g = FpVar::from(go[first + j].clone());
                    let right = p * &g;
                    next.push(p - &right);
                    next.push(right);
                }
                first += ind.len();
                ind = next;
            }
            debug_assert_eq!(ind.len(), LEAVES);
            for (j, p) in ind.iter().enumerate() {
                if t.leaf[j] != 0 {
                    score += p * Fr::from(t.leaf[j] as u64);
                }
            }
            if let Some(x) = self.x {
                score_v += t.leaf[hatch_model::tree_leaf(t, &x)] as u128;
            }
        }
        // score ≥ threshold: score - threshold + 2^40 has bit 40 set
        let shift = 1u128 << S_BITS;
        let d = score - FpVar::constant(Fr::from(self.model.threshold)) + FpVar::constant(Fr::from(shift));
        let dv = self.x.map(|_| score_v + shift - self.model.threshold as u128);
        let bits = decompose(&d, dv, S_BITS + 1)?;
        bits[S_BITS].enforce_equal(&Boolean::TRUE)?;
        Ok(())
    }
}

/// Field element → 32 bytes big-endian.
pub fn fq_be<F: PrimeField>(f: F) -> Vec<u8> {
    let mut v = f.into_bigint().to_bytes_be();
    while v.len() < 32 {
        v.insert(0, 0);
    }
    v
}
