// Hatch keeper. Anyone can run one; several at once are safe.
//   HATCH_KEEPER_SECRET=S...  node keeper/keeper.ts
// or, with the Stellar CLI:  HATCH_KEEPER_KEY=hatch-keeper node keeper/keeper.ts
// Optional: HATCH_RPCS=url1,url2  HATCH_DEPLOYMENTS=path/to/deployments.json
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET } from "../sdk/hatch.ts";
import { rpcChain } from "./chain.ts";
import { Keeper } from "./core.ts";

const depPath = process.env.HATCH_DEPLOYMENTS ?? new URL("../deployments.testnet.json", import.meta.url);
const dep = JSON.parse(readFileSync(depPath, "utf8"));
const secret =
  process.env.HATCH_KEEPER_SECRET ??
  (process.env.HATCH_KEEPER_KEY && execSync(`stellar keys show ${process.env.HATCH_KEEPER_KEY}`).toString().trim());
if (!secret) throw new Error("set HATCH_KEEPER_SECRET or HATCH_KEEPER_KEY");
const kp = Keypair.fromSecret(secret);
const rpcs = (process.env.HATCH_RPCS ?? TESTNET.rpcUrl).split(",");

const keeper = new Keeper(rpcChain(rpcs, TESTNET.passphrase, dep.hatch_evac, kp), dep.hatch_evac);

// Pick up orders armed in the last ~7 days (the RPC's event window), then follow new ledgers.
const latest = await rpcChain(rpcs, TESTNET.passphrase, dep.hatch_evac, kp).latestLedger();
keeper.cursor = Math.max(dep.deployed_ledger ?? 0, latest - 120_000);
console.log(`hatch keeper ${kp.publicKey()} watching ${dep.hatch_evac} from ledger ${keeper.cursor}`);

for (;;) {
  try {
    await keeper.tick();
  } catch (e: any) {
    console.error("tick failed:", e?.message ?? e);
  }
  await new Promise((ok) => setTimeout(ok, 5_000)); // one ledger
}
