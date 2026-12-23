// Spike S1 on testnet, against Blend's real testnet pool:
//   Bob supplies XLM → signs a standing order (auth entry only) → arms it.
//   A keeper (a different account, paying the fee) fires it once the alarm is
//   true; Blend pays Bob. Before that, a keeper attempt with a false alarm fails.
// Keys come from the local Stellar CLI (`stellar keys generate hatch-bob ...`).
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Keypair, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";

const dep = JSON.parse(readFileSync(new URL("../deployments.testnet.json", import.meta.url), "utf8"));
const net: h.Net = { ...h.TESTNET, hatch: dep.hatch_evac };
const kp = (name: string) => Keypair.fromSecret(execSync(`stellar keys show ${name}`).toString().trim());
const [admin, bob, keeper] = ["hatch-deployer", "hatch-bob", "hatch-keeper"].map(kp);
const link = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
const XLM = 10_000_000n;

async function run(signer: Keypair, contractId: string, method: string, args: xdr.ScVal[]) {
  const { tx } = await h.prepare(net, signer.publicKey(), contractId, method, args);
  tx.sign(signer);
  return h.send(net, tx);
}

const ustry: h.AssetRef = { other: "USTRY" };
const setPrice = (p: bigint) => run(admin, dep.mock_oracle, "set_price", [h.assetVal(ustry), h.i128(p)]);

async function supplied(who: string): Promise<bigint> {
  const pos = await h.read(net, who, dep.blend_pool, "get_positions", [h.addr(who)]);
  return BigInt(pos.supply?.get?.(0) ?? pos.supply?.[0] ?? 0);
}

const out: Record<string, string> = {};

// 1. two normal oracle rounds
out.price1 = link((await setPrice(1_0000000n)).hash);
out.price2 = link((await setPrice(1_0100000n)).hash);

// 2. Bob supplies 100 XLM to the Blend testnet pool
const sup = h.blendExit(dep.blend_pool, bob.publicKey(), dep.xlm, 100n * XLM, 0);
out.bobSupplies = link((await run(bob, dep.blend_pool, "submit", sup.args)).hash);
console.log("Bob's Blend supply (b-tokens):", await supplied(bob.publicKey()));

// 3. Bob signs the standing order and arms it
const latest = (await h.server(net).getLatestLedger()).sequence;
const exit = h.blendExit(dep.blend_pool, bob.publicKey(), dep.xlm, h.I128_MAX, 1);
const order: h.Order = {
  owner: bob.publicKey(),
  ...exit,
  alarms: [{ kind: "OracleJump", oracle: dep.mock_oracle, asset: ustry, maxBps: 5000 }],
  anyOf: true,
  minOut: [{ token: dep.xlm, amount: 99n * XLM }],
  tipToken: dep.xlm,
  tip: 1n * XLM,
  validUntil: latest + 17_280 * 7,
};
const id = h.randomId();
const entry = await h.signOrder(net, id, order, bob);
out.arm = link((await run(bob, dep.hatch_evac, "arm", h.armArgs(id, order, entry))).hash);
console.log("order id", h.hex(id), "alarms now:", await h.check(net, keeper.publicKey(), id));

// 4. keeper tries while the alarm is false → must not even simulate
const stored = await h.getEntry(net, keeper.publicKey(), id);
try {
  await h.prepareTrigger(net, keeper.publicKey(), id, stored.auth);
  throw new Error("BUG: trigger simulated with a false alarm");
} catch (e: any) {
  if (String(e.message).startsWith("BUG")) throw e;
  console.log("false alarm refused ✔", String(e.message).match(/Error\(Contract, #\d+\)/)?.[0]);
}

// 5. the manipulated round, then the keeper fires with Bob's stored signature
out.pump = link((await setPrice(101_0000000n)).hash);
console.log("alarms now:", await h.check(net, keeper.publicKey(), id));
const { tx, sim } = await h.prepareTrigger(net, keeper.publicKey(), id, stored.auth);
tx.sign(keeper); // the keeper signs only its own transaction envelope
const fired = await h.send(net, tx);
out.keeperFires = link(fired.hash);

console.log("Bob's Blend supply after:", await supplied(bob.publicKey()));
console.log("trigger min resource fee (stroops):", (sim as any).minResourceFee);
console.log(JSON.stringify(out, null, 2));
import("node:fs").then((fs) => fs.writeFileSync(new URL("../docs/results/s1-result.testnet.json", import.meta.url), JSON.stringify({ orderId: h.hex(id), ...out }, null, 2)));
