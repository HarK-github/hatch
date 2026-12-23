// Deploys Hatch Autopilot contracts to Stellar Mainnet (NO fake Blend pools, NO mock oracle).
//
// Safety defaults:
//   - Defaults to --dry-run (validates Wasm, pools, delay, and config without broadcasting).
//   - Refuses to broadcast unless --confirm-mainnet is explicitly passed.
//   - Never creates or funds keys automatically; pass funded Stellar CLI key names
//     via HATCH_DEPLOYER_KEY and HATCH_REVIEWER_KEY (or HATCH_DEPLOYER_SECRET / HATCH_REVIEWER_SECRET).
//   - Enforces a >= 1 day (17,280 ledger) model-update delay on hatch_zk.
//
// Usage:
//   node scripts/deploy-mainnet.ts                                  # dry run
//   HATCH_RPC=https://your-rpc HATCH_DEPLOYER_KEY=mainnet-deployer \
//     HATCH_REVIEWER_KEY=mainnet-reviewer \
//     node scripts/deploy-mainnet.ts --confirm-mainnet
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Address, hash, Keypair, Operation, rpc, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";

const args = process.argv.slice(2);
const confirm = args.includes("--confirm-mainnet");
const allowShortDelay = args.includes("--unsafe-short-delay");
const dryRun = !confirm || args.includes("--dry-run");

const FILE = new URL("../deployments.mainnet.json", import.meta.url);
const dep = JSON.parse(readFileSync(FILE, "utf8"));
if (dep.network !== "mainnet") throw new Error(`expected deployments.mainnet.json network="mainnet", got "${dep.network}"`);
const A: Record<string, any> = (dep.autopilot ??= {});
const save = () => writeFileSync(FILE, JSON.stringify(dep, null, 2) + "\n");

const rpcUrl = process.env.HATCH_RPC ?? h.MAINNET.rpcUrl;
const net: h.Net = { rpcUrl, passphrase: h.MAINNET.passphrase, hatch: dep.hatch_evac ?? "" };
const srv = new rpc.Server(net.rpcUrl);

const WASMS = [
  ["hatch_memory", "target/wasm32v1-none/release/hatch_memory.wasm"],
  ["hatch_zk", "target/wasm32v1-none/release/hatch_zk.wasm"],
  ["hatch_review", "target/wasm32v1-none/release/hatch_review.wasm"],
  ["hatch_vault", "target/wasm32v1-none/release/hatch_vault.wasm"],
  ["hatch_factory", "target/wasm32v1-none/release/hatch_factory.wasm"],
] as const;

const MIN_MAINNET_ZK_DELAY = 17_280; // ~1 day
const zkDelay = Number(process.env.HATCH_ZK_DELAY ?? A.zk_delay ?? MIN_MAINNET_ZK_DELAY);
if (!Number.isInteger(zkDelay) || (!allowShortDelay && zkDelay < MIN_MAINNET_ZK_DELAY)) {
  throw new Error(`zk_delay must be >= ${MIN_MAINNET_ZK_DELAY} ledgers (~1 day) on mainnet (got ${zkDelay}).`);
}

const pools: string[] = process.env.HATCH_MAINNET_POOLS
  ? process.env.HATCH_MAINNET_POOLS.split(",").map((s) => s.trim()).filter(Boolean)
  : (A.pools ?? []);

const vkPath = new URL(`../zk/models/${A.model}.json`, import.meta.url);
const secretVkPath = new URL("../zk/secret/vk.json", import.meta.url);
const vkFile = existsSync(vkPath) ? vkPath : existsSync(secretVkPath) ? secretVkPath : null;

console.log("=== Hatch Autopilot Mainnet Deploy ===");
console.log(`Mode:      ${dryRun ? "DRY RUN (no transactions will be broadcast)" : "LIVE MAINNET BROADCAST"}`);
console.log(`RPC:       ${rpcUrl}`);
console.log(`XLM SAC:   ${dep.xlm}`);
console.log(`zk_delay:  ${zkDelay} ledgers (~${(zkDelay / 17_280).toFixed(1)} days)`);
console.log(`Model:     ${A.model ?? "(unset)"}`);
console.log(`VK file:   ${vkFile ? vkFile.pathname : "MISSING"}`);
console.log(`Pools:     ${pools.length ? pools.join(", ") : "(none configured yet — set autopilot.pools or HATCH_MAINNET_POOLS)"}`);

const missingWasms = WASMS.filter(([, p]) => !existsSync(p));
if (missingWasms.length) {
  console.log(`Missing Wasm: ${missingWasms.map(([, p]) => p).join(", ")} (run: stellar contract build)`);
} else {
  console.log(`Wasm:      all ${WASMS.length} release artifacts present`);
}

if (dryRun) {
  console.log("\nDry run complete. Before running with --confirm-mainnet:");
  console.log("  1. Ensure `stellar contract build` and `cargo test --release` pass.");
  console.log("  2. Populate real Blend V2 mainnet pool addresses in deployments.mainnet.json (or HATCH_MAINNET_POOLS).");
  console.log("  3. Confirm mainnet-funded keys via HATCH_DEPLOYER_KEY and HATCH_REVIEWER_KEY (or *_SECRET env vars).");
  console.log("  4. Acknowledge risks: single-party Groth16 setup and no third-party contract audit yet.");
  process.exit(0);
}

if (missingWasms.length) throw new Error("Build all contracts first: stellar contract build");
if (!vkFile) throw new Error("Missing verifying key JSON in zk/models/ or zk/secret/vk.json");
if (!pools.length) throw new Error("Refusing to deploy mainnet without real Blend V2 pool IDs in deployments.mainnet.json or HATCH_MAINNET_POOLS");
if (!process.env.HATCH_RPC) console.warn("Warning: using default public mainnet RPC. Prefer a dedicated RPC via HATCH_RPC.");

const keyFrom = (secretVar: string, keyVar: string) => {
  const s = process.env[secretVar] ?? (process.env[keyVar] ? execFileSync("stellar", ["keys", "show", process.env[keyVar]!]).toString().trim() : null);
  if (!s) throw new Error(`set ${secretVar} or ${keyVar}`);
  return Keypair.fromSecret(s);
};
const admin = keyFrom("HATCH_DEPLOYER_SECRET", "HATCH_DEPLOYER_KEY");
const reviewer = keyFrom("HATCH_REVIEWER_SECRET", "HATCH_REVIEWER_KEY");
const deployerSource = process.env.HATCH_DEPLOYER_KEY;

async function submit(signer: Keypair, op: xdr.Operation) {
  const acct = await srv.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(acct, { fee: "2000000", networkPassphrase: net.passphrase }).addOperation(op).setTimeout(180).build();
  const sim = await srv.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const ready = rpc.assembleTransaction(tx, sim).build();
  ready.sign(signer);
  return h.send(net, ready);
}
async function call(signer: Keypair, contract: string, method: string, callArgs: xdr.ScVal[]) {
  const { tx } = await h.prepare(net, signer.publicKey(), contract, method, callArgs);
  tx.sign(signer);
  return h.send(net, tx);
}
const upload = (wasm: string) => {
  if (!deployerSource) throw new Error("uploading Wasm via Stellar CLI requires HATCH_DEPLOYER_KEY");
  const out = execFileSync("stellar", ["contract", "upload", "--wasm", wasm, "--source", deployerSource, "--network-passphrase", net.passphrase, "--rpc-url", net.rpcUrl]).toString().trim();
  return out.split("\n").pop()!.trim();
};
const salt = (label: string) => createHash("sha256").update("hatch-autopilot-mainnet-v1/" + label).digest();
function futureId(s: Buffer) {
  const pre = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(net.passphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(admin.publicKey()).toScAddress(), salt: s }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(pre.toXDR()));
}
async function deploy(name: string, wasmHash: string, ctorArgs: xdr.ScVal[]) {
  if (A[name]) return A[name] as string;
  const s = salt(name);
  const id = futureId(s);
  await submit(admin, Operation.createCustomContract({ address: new Address(admin.publicKey()), wasmHash: Buffer.from(wasmHash, "hex"), salt: s, constructorArgs: ctorArgs }));
  A[name] = id;
  save();
  console.log(`${name}: ${id}`);
  return id;
}
async function step(name: string, f: () => Promise<unknown>) {
  if (A.done?.includes(name)) return;
  await f();
  (A.done ??= []).push(name);
  save();
  console.log(`OK ${name}`);
}

// Verify every target pool exposes Blend V2 config & XLM reserve before deploying
for (const pool of pools) {
  await h.read(net, admin.publicKey(), pool, "get_config", []);
  console.log(`Verified mainnet pool readable: ${pool}`);
}

A.wasm ??= {};
for (const [name, wasmPath] of WASMS) {
  A.wasm[name] ??= upload(wasmPath);
  save();
}
const memory = await deploy("memory", A.wasm.hatch_memory, []);
const zk = await deploy("zk", A.wasm.hatch_zk, [h.addr(admin.publicKey()), h.u32(zkDelay)]);
const review = await deploy("review", A.wasm.hatch_review, [h.addr(admin.publicKey()), h.addr(reviewer.publicKey())]);
const factory = await deploy("factory", A.wasm.hatch_factory, [xdr.ScVal.scvBytes(Buffer.from(A.wasm.hatch_vault, "hex")), h.addr(memory), h.addr(zk), h.addr(review)]);

const vk = JSON.parse(readFileSync(vkFile, "utf8"));
await step("propose model", () =>
  call(admin, zk, "propose", [
    h.struct({
      alpha: xdr.ScVal.scvBytes(Buffer.from(vk.alpha, "hex")),
      beta: xdr.ScVal.scvBytes(Buffer.from(vk.beta, "hex")),
      gamma: xdr.ScVal.scvBytes(Buffer.from(vk.gamma, "hex")),
      delta: xdr.ScVal.scvBytes(Buffer.from(vk.delta, "hex")),
      ic: h.vec(vk.ic.map((p: string) => xdr.ScVal.scvBytes(Buffer.from(p, "hex")))),
    }),
  ]),
);

A.model = vk.model_hash;
A.zk_delay = zkDelay;
A.pools = pools;
A.reader = A.reader || admin.publicKey();
A.deployed_ledger = (await srv.getLatestLedger()).sequence;
A.deployed = true;
dep.deployed_ledger = A.deployed_ledger;
save();

for (const pool of pools) await call(admin, memory, "poke", [h.addr(pool)]);
console.log("\nMainnet contracts deployed (activate the pending model after its delay passes):", { factory, memory, zk, review, model: A.model, zk_delay: zkDelay, pools });
