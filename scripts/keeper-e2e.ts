// End-to-end with the real keeper running (`npm run keeper`): Bob supplies to the
// Blend testnet pool and arms an order; we pump the oracle; then we only WAIT.
// Passes when the keeper — not this script — has fired the order.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Keypair, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";

const dep = JSON.parse(readFileSync(new URL("../deployments.testnet.json", import.meta.url), "utf8"));
const net: h.Net = { ...h.TESTNET, hatch: dep.hatch_evac };
const kp = (n: string) => Keypair.fromSecret(execSync(`stellar keys show ${n}`).toString().trim());
const [admin, bob] = ["hatch-deployer", "hatch-bob"].map(kp);
const XLM = 10_000_000n;
const ustry: h.AssetRef = { other: "USTRY" };

async function run(s: Keypair, id: string, m: string, args: xdr.ScVal[]) {
  const { tx } = await h.prepare(net, s.publicKey(), id, m, args);
  tx.sign(s);
  return h.send(net, tx);
}
const setPrice = (p: bigint) => run(admin, dep.mock_oracle, "set_price", [h.assetVal(ustry), h.i128(p)]);

await setPrice(1_0000000n);
await setPrice(1_0000000n);
await run(bob, dep.blend_pool, "submit", h.blendExit(dep.blend_pool, bob.publicKey(), dep.xlm, 50n * XLM, 0).args);

const latest = (await h.server(net).getLatestLedger()).sequence;
const order: h.Order = {
  owner: bob.publicKey(),
  ...h.blendExit(dep.blend_pool, bob.publicKey(), dep.xlm, h.I128_MAX, 1),
  alarms: [{ kind: "OracleJump", oracle: dep.mock_oracle, asset: ustry, maxBps: 5000 }],
  anyOf: true,
  minOut: [{ token: dep.xlm, amount: 49n * XLM }],
  tipToken: dep.xlm,
  tip: XLM / 2n,
  validUntil: latest + 17_280,
};
const id = h.randomId();
await run(bob, dep.hatch_evac, "arm", h.armArgs(id, order, await h.signOrder(net, id, order, bob)));
console.log("armed", h.hex(id));
await new Promise((ok) => setTimeout(ok, 15_000)); // let the keeper see it
const pump = await setPrice(100_0000000n);
console.log("pumped at ledger", pump.ledger, "— now waiting for the keeper");

for (let i = 0; i < 24; i++) {
  await new Promise((ok) => setTimeout(ok, 5_000));
  const e = await h.getEntry(net, bob.publicKey(), id);
  if (e.state === 1) {
    const now = (await h.server(net).getLatestLedger()).sequence;
    console.log(`fired by the keeper ✔ (within ${now - pump.ledger} ledgers of the pump)`);
    process.exit(0);
  }
}
console.error("keeper did not fire within 2 minutes");
process.exit(1);
