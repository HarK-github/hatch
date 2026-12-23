//! Integration tests: Hatch against the real Blend V2 and Comet Wasm
//! (the same builds that are deployed on testnet; hashes in wasm/README.md).
//! Run `stellar contract build` first: the mock oracle is loaded as Wasm so its
//! code hash is real (needed for the CodeChanged alarm).
#![cfg(test)]

mod fixture;
mod evac_blend;
mod evac_comet;
mod guard;
mod registry;
mod yieldblox_replay;
mod zk;
mod autopilot;
mod shield;
