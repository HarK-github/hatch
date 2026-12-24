// Deploys Hatch Autopilot to testnet, with its own Blend world to move between.
//
// Blend's testnet has one public pool (TestnetV2). Moving needs at least two, and a
// new Blend pool only turns on once its backstop holds enough BLND:USDC pool tokens,
// which we can't get on testnet. So this deploys a second Blend system from the
// exact code Blend installed on testnet (pool a41fc53d…, backstop c1f4502a…,
// emitter 438a5528…, factory 31328050… — the same hashes as mainnet) with our own
// test BLND and USDC, two pools with different rates, lenders and a borrower, and
// then Hatch's contracts. TestnetV2 stays on the list too.
//
// Resumable: every address is saved to deployments.testnet.json under "autopilot"
// as soon as it exists; a rerun skips finished steps.
// Keys come from the local Stellar CLI config (never from the repo).
// usage: node scripts/deploy-autopilot.ts
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Address, Asset, hash, Keypair, Operation, rpc, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";

const FILE = new URL("../deployments.testnet.json", import.meta.url);
const dep = JSON.parse(readFileSync(FILE, "utf8"));
const A: Record<string, any> = (dep.autopilot ??= {});
const save = () => writeFileSync(FILE, JSON.stringify(dep, null, 2) + "\n");
const net: h.Net = { ...h.TESTNET, hatch: dep.hatch_evac };
const srv = new rpc.Server(net.rpcUrl);
const cli = (c: string) => execSync(c, { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
const key = (name: string) => {
  try {
    cli(`stellar keys address ${name}`);
  } catch {
    cli(`stellar keys generate ${name} --network testnet --fund`);
  }
  return Keypair.fromSecret(cli(`stellar keys show ${name}`));
};
const admin = key("hatch-deployer");
const lender = key("hatch-lender");
const borrower = key("hatch-borrower");
const reviewer = key("hatch-reviewer");
const XLM = dep.xlm as string; // native XLM's contract on testnet
const U = 10_000_000n; // 7 decimals

async function submit(signer: Keypair, op: xdr.Operation) {
  const acct = await srv.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(acct, { fee: "2000000", networkPassphrase: net.passphrase }).addOperation(op).setTimeout(180).build();
  const sim = await srv.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const ready = rpc.assembleTransaction(tx, sim).build();
  ready.sign(signer);
  return h.send(net, ready);
}
async function classic(signer: Keypair, op: xdr.Operation) {
  const acct = await srv.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(acct, { fee: "100000", networkPassphrase: net.passphrase }).addOperation(op).setTimeout(180).build();
  tx.sign(signer);
  return h.send(net, tx);
}
async function call(signer: Keypair, contract: string, method: string, args: xdr.ScVal[]) {
  const { tx } = await h.prepare(net, signer.publicKey(), contract, method, args);
  tx.sign(signer);
  return h.send(net, tx);
}
const upload = (wasm: string) => cli(`stellar contract upload --wasm ${wasm} --source hatch-deployer --network testnet`).split("\n").pop()!;
const salt = (label: string) => createHash("sha256").update("hatch-autopilot-v1/" + label).digest();
/** The address a contract deployed by `admin` with this salt will have. */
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
async function deploy(name: string, wasmHash: string, args: xdr.ScVal[]) {
  if (A[name]) return A[name] as string;
  const s = salt(name);
  const id = futureId(s);
  await submit(admin, Operation.createCustomContract({ address: new Address(admin.publicKey()), wasmHash: Buffer.from(wasmHash, "hex"), salt: s, constructorArgs: args }));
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
  console.log(`✔ ${name}`);
}
const bytes32 = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
const req = (t: number, asset: string, amount: bigint) => h.struct({ address: h.addr(asset), amount: h.i128(amount), request_type: h.u32(t) });
const submitReq = (who: Keypair, pool: string, reqs: xdr.ScVal[]) => call(who, pool, "submit", [h.addr(who.publicKey()), h.addr(who.publicKey()), h.addr(who.publicKey()), h.vec(reqs)]);

// ---------- 1. test tokens: BLND and USDC issued by the deployer ----------
for (const code of ["HBLND", "HUSDC"]) {
  if (A[code]) continue;
  const asset = new Asset(code, admin.publicKey());
  try {
    cli(`stellar contract asset deploy --asset ${code}:${admin.publicKey()} --source hatch-deployer --network testnet`);
  } catch (e: any) {
    if (!String(e.stderr ?? e).includes("ExistingValue") && !String(e.stderr ?? e).includes("already")) throw e;
  }
  A[code] = asset.contractId(net.passphrase);
  save();
  console.log(`${code}: ${A[code]}`);
}
const [BLND, USDC] = [A.HBLND, A.HUSDC];

// ---------- 2. Blend protocol from Blend's installed code ----------
A.wasm ??= {};
A.wasm.comet ??= upload("contracts/tests/wasm/comet.wasm"); // not on testnet in this build
A.wasm.pool = "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e";
A.wasm.backstop = "c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2";
A.wasm.emitter = "438a5528cff17ede6fe515f095c43c5f15727af17d006971485e52462e7e7b89";
A.wasm.pool_factory = "31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9";
save();
const backstopId = futureId(salt("backstop"));
const factoryId = futureId(salt("pool_factory"));
const comet = await deploy("comet", A.wasm.comet, []);
const emitter = await deploy("emitter", A.wasm.emitter, []);
await step("comet init", () =>
  call(admin, comet, "init", [
    h.addr(admin.publicKey()),
    h.vec([h.addr(BLND), h.addr(USDC)]),
    h.vec([h.i128(8_000_000n), h.i128(2_000_000n)]),
    h.vec([h.i128(1_000n * U), h.i128(25n * U)]),
    h.i128(30_000n),
  ]),
);
await step("comet join", () =>
  call(admin, comet, "join_pool", [h.i128(199_900n * U), h.vec([h.i128(2_000_000n * U), h.i128(50_000n * U)]), h.addr(admin.publicKey())]),
);
await step("BLND admin to emitter", () => call(admin, BLND, "set_admin", [h.addr(emitter)]));
await step("emitter init", () => call(admin, emitter, "initialize", [h.addr(BLND), h.addr(backstopId), h.addr(comet)]));
await deploy("backstop", A.wasm.backstop, [h.addr(comet), h.addr(emitter), h.addr(BLND), h.addr(USDC), h.addr(factoryId), h.vec([])]);
await deploy("pool_factory", A.wasm.pool_factory, [h.struct({ backstop: h.addr(backstopId), blnd_id: h.addr(BLND), pool_hash: bytes32(A.wasm.pool) })]);

// ---------- 3. our price feed and two pools ----------
A.wasm.mock_oracle ??= upload("target/wasm32v1-none/release/mock_oracle.wasm");
save();
const oracle = await deploy("oracle", A.wasm.mock_oracle, [h.addr(admin.publicKey())]); // Option<Address>: Some(admin)
// Storm is only for fire drills (scripts/drill.ts), so it gets its own price feed: a fake
// price there can never reach Harbor or Meadow.
const stormOracle = await deploy("oracle_storm", A.wasm.mock_oracle, [h.addr(admin.publicKey())]);
for (const [name, o] of [["prices", oracle], ["storm prices", stormOracle]] as const)
  await step(name, async () => {
    const price = (asset: string, p: bigint) => call(admin, o, "set_price", [h.assetVal({ stellar: asset }), h.i128(p)]);
    await price(XLM, 1_000_000n); // $0.10
    await price(USDC, 10_000_000n); // $1.00
  });
const reserve = (rBase: bigint) =>
  h.struct({
    c_factor: h.u32(7_500_000),
    decimals: h.u32(7),
    enabled: xdr.ScVal.scvBool(true),
    index: h.u32(0),
    l_factor: h.u32(7_500_000),
    max_util: h.u32(9_500_000),
    r_base: h.u32(Number(rBase)),
    r_one: h.u32(500_000),
    r_two: h.u32(5_000_000),
    r_three: h.u32(15_000_000),
    reactivity: h.u32(20),
    supply_cap: h.i128(100_000_000n * U),
    util: h.u32(7_500_000),
  });
const pools: Record<string, { name: string; rBase: bigint; lend: bigint; borrow: bigint; oracle: string }> = {
  pool_harbor: { name: "Harbor", rBase: 100_000n, lend: 3_000n, borrow: 900n, oracle },
  pool_meadow: { name: "Meadow", rBase: 300_000n, lend: 3_000n, borrow: 2_100n, oracle },
  pool_storm: { name: "Storm", rBase: 100_000n, lend: 2_000n, borrow: 600n, oracle: stormOracle },
};
for (const [k, p] of Object.entries(pools)) {
  if (!A[k]) {
    const { result } = await call(admin, A.pool_factory, "deploy", [
      h.addr(admin.publicKey()),
      xdr.ScVal.scvString(p.name),
      xdr.ScVal.scvBytes(salt(k)),
      h.addr(p.oracle),
      h.u32(1_000_000),
      h.u32(4),
      h.i128(1n * U),
    ]);
    A[k] = Address.fromScVal(result!).toString();
    save();
    console.log(`${p.name} pool: ${A[k]}`);
  }
  const pool = A[k];
  await step(`${k} reserves`, async () => {
    for (const asset of [XLM, USDC]) {
      await call(admin, pool, "queue_set_reserve", [h.addr(asset), reserve(p.rBase)]);
      await call(admin, pool, "set_reserve", [h.addr(asset)]);
    }
  });
  await step(`${k} backstop`, async () => {
    await call(admin, A.backstop, "deposit", [h.addr(admin.publicKey()), h.addr(pool), h.i128(50_000n * U)]);
    await call(admin, pool, "set_status", [h.u32(3)]);
    await call(admin, pool, "update_status", []);
  });
}

// ---------- 4. lenders and a borrower, so the pools pay different rates ----------
await step("borrower trusts HUSDC", async () => {
  await classic(borrower, Operation.changeTrust({ asset: new Asset("HUSDC", admin.publicKey()) }));
  await call(admin, USDC, "mint", [h.addr(borrower.publicKey()), h.i128(10_000n * U)]);
});
for (const [k, p] of Object.entries(pools)) {
  await step(`${k} lend`, () => submitReq(lender, A[k], [req(0, XLM, p.lend * U)]));
  await step(`${k} borrow`, () => submitReq(borrower, A[k], [req(2, USDC, 3_000n * U), req(4, XLM, p.borrow * U)]));
}
// test USDC earns in Harbor and Meadow too, at different rates, so USDC vaults have somewhere to move
const usdcBorrow: Record<string, bigint> = { pool_harbor: 300n, pool_meadow: 900n };
for (const [k, b] of Object.entries(usdcBorrow)) {
  await step(`${k} usdc lend`, () => submitReq(admin, A[k], [req(0, USDC, 1_500n * U)]));
  await step(`${k} usdc borrow`, () => submitReq(borrower, A[k], [req(4, USDC, b * U)]));
}
// anyone can swap test XLM for test USDC on Stellar's exchange: the issuer keeps a standing offer
await step("usdc offer", () =>
  classic(admin, Operation.manageSellOffer({ selling: new Asset("HUSDC", admin.publicKey()), buying: Asset.native(), amount: "1000000", price: "9" })),
);

// ---------- 5. Hatch Autopilot ----------
for (const c of ["hatch_memory", "hatch_zk", "hatch_review", "hatch_factory", "hatch_shield"]) {
  A.wasm[c] ??= upload(`target/wasm32v1-none/release/${c}.wasm`);
  save();
}
// the vault code changes between builds: upload is idempotent and returns its hash
A.wasm.hatch_vault = upload("target/wasm32v1-none/release/hatch_vault.wasm");
// OpenZeppelin smart wallet (wallet/): people who keep money in Blend directly add a shield to it
A.wasm.hatch_wallet = upload("wallet/target/wasm32v1-none/release/hatch_wallet.wasm");
save();
const memory = await deploy("memory", A.wasm.hatch_memory, []);
const ZK_DELAY = 60; // ~5 minutes on testnet (mainnet: a day or more), so users can see a new model coming
const zk = await deploy("zk", A.wasm.hatch_zk, [h.addr(admin.publicKey()), h.u32(ZK_DELAY)]);
const review = await deploy("review", A.wasm.hatch_review, [h.addr(admin.publicKey()), h.addr(reviewer.publicKey())]);
// a new vault build needs a new factory. Vaults made by older factories keep their code and stay listed.
const factory = await deploy(`factory_${A.wasm.hatch_vault.slice(0, 8)}`, A.wasm.hatch_factory, [bytes32(A.wasm.hatch_vault), h.addr(memory), h.addr(zk), h.addr(review)]);
if (A.factory && A.factory !== factory && !(A.old_factories ??= []).includes(A.factory)) A.old_factories.push(A.factory);
A.factory = factory;
save();
const shield = await deploy("shield", A.wasm.hatch_shield, [h.addr(memory)]);

// the model: only its verifying key goes on-chain (and in zk/models/); the trees stay private
const vkFile = readFileSync(new URL("../zk/secret/vk.json", import.meta.url), "utf8");
const vk = JSON.parse(vkFile);
await step(`propose model ${vk.model_hash.slice(0, 8)}`, () =>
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
save();
await step(`activate model ${vk.model_hash.slice(0, 8)}`, async () => {
  for (;;) {
    try {
      return await call(admin, zk, "activate", []);
    } catch (e: any) {
      console.log(`  model is waiting out its ${ZK_DELAY}-ledger delay…`);
      await new Promise((ok) => setTimeout(ok, 30_000));
    }
  }
});

// ---------- 6. first snapshots ----------
A.pools = [A.pool_harbor, A.pool_meadow, dep.blend_pool];
A.pool_names = { [A.pool_harbor]: "Harbor (Hatch test pool)", [A.pool_meadow]: "Meadow (Hatch test pool)", [dep.blend_pool]: "Blend TestnetV2 (Blend's own)", [A.pool_storm]: "Storm (fire drills only)" };
A.drill = { pool: A.pool_storm, oracle: stormOracle }; // not in A.pools: nobody picks Storm, it exists to be crashed
A.usdc_issuer = admin.publicKey(); // the site's test USDC trade needs it
A.tokens = { XLM, HUSDC: USDC, HBLND: BLND };
A.reader = admin.publicKey(); // the app simulates public reads from this funded account
A.deployed_ledger ??= (await srv.getLatestLedger()).sequence; // the first deploy: events before it aren't Hatch's
save();
for (const p of [...A.pools, A.pool_storm]) await call(admin, memory, "poke", [h.addr(p)]);
console.log("\nAutopilot is live on testnet:", JSON.stringify({ factory, shield, memory, zk, review, model: A.model, pools: A.pools }, null, 2));

