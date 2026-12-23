// Register Blend's testnet pool in hatch_registry: an official exit plan with the
// pool's code pinned, and a watcher key that can only flag status.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Keypair, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";

const dep = JSON.parse(readFileSync(new URL("../deployments.testnet.json", import.meta.url), "utf8"));
const net: h.Net = { ...h.TESTNET, hatch: dep.hatch_evac };
const kp = (n: string) => Keypair.fromSecret(execSync(`stellar keys show ${n}`).toString().trim());
const [admin, watcher] = ["hatch-deployer", "hatch-watcher"].map(kp);
async function run(s: Keypair, m: string, args: xdr.ScVal[]) {
  const { tx } = await h.prepare(net, s.publicKey(), dep.hatch_registry, m, args);
  tx.sign(s);
  return h.send(net, tx);
}
const proto = h.sym("blend_testnet");
const str = (s: string) => xdr.ScVal.scvString(s);
const pin = await h.wasmHash(net, dep.blend_pool);
const plan = h.struct({
  contracts: h.vec([h.struct({ contract: h.addr(dep.blend_pool), wasm: h.bytes(h.unhex(pin)) })]),
  exits: h.vec([h.struct({ target: h.addr(dep.blend_pool), func: h.sym("submit"), about: str("withdraw (1) / withdraw collateral (3) to yourself") })]),
  app_cid: str(process.env.APP_CID ?? ""),
  app_hash: h.bytes(h.unhex(process.env.APP_HASH ?? "00".repeat(32))),
  version: h.u32(1),
});
try {
  await run(admin, "register", [proto, h.addr(admin.publicKey())]);
} catch (e: any) {
  if (!/#1\)/.test(e.message)) throw e; // already registered
}
await run(admin, "publish", [proto, plan]);
await run(admin, "set_watcher", [proto, h.addr(watcher.publicKey())]);
console.log("published plan for blend_testnet, pool pinned to", pin, "watcher", watcher.publicKey());
