// Testnet demo scenes, one per alarm that can be triggered on testnet, plus a trust scene.
// Needs the keeper running (`npm run keeper`): this script never fires an order itself,
// it only arms one, makes the alarm true, and waits for the keeper.
// Writes docs/results/demo-result.testnet.json with every tx hash.
import { execFileSync, execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { Keypair, xdr, scValToNative } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";

const dep = JSON.parse(readFileSync(new URL("../deployments.testnet.json", import.meta.url), "utf8"));
const net: h.Net = { ...h.TESTNET, hatch: dep.hatch_evac };
const cli = (c: string) => execSync(c, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
const kp = (n: string) => Keypair.fromSecret(cli(`stellar keys show ${n}`));
const [admin, bob, keeper, watcher] = ["hatch-deployer", "hatch-bob", "hatch-keeper", "hatch-watcher"].map(kp);
const XLM = 10_000_000n;
const DEMO: h.AssetRef = { other: "DEMO" };
const link = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;

async function run(s: Keypair, id: string, m: string, args: xdr.ScVal[], retry = 1): Promise<any> {
  try {
    const { tx } = await h.prepare(net, s.publicKey(), id, m, args);
    tx.sign(s);
    return await h.send(net, tx);
  } catch (e) {
    // pool state can move between simulation and inclusion; re-simulate once
    if (retry > 0) return run(s, id, m, args, retry - 1);
    throw e;
  }
}

/** Bob supplies 20 XLM and arms a full-exit order guarded by one alarm. */
async function arm(alarm: h.Alarm) {
  await run(bob, dep.blend_pool, "submit", h.blendExit(dep.blend_pool, bob.publicKey(), dep.xlm, 20n * XLM, 0).args);
  const latest = (await h.server(net).getLatestLedger()).sequence;
  const order: h.Order = {
    owner: bob.publicKey(),
    ...h.blendExit(dep.blend_pool, bob.publicKey(), dep.xlm, h.I128_MAX, 1),
    alarms: [alarm],
    anyOf: true,
    minOut: [{ token: dep.xlm, amount: 19n * XLM }],
    tipToken: dep.xlm,
    tip: XLM / 10n,
    validUntil: latest + 17_280,
  };
  const id = h.randomId();
  const r = await run(bob, dep.hatch_evac, "arm", h.armArgs(id, order, await h.signOrder(net, id, order, bob)));
  return { id, order, arm: r.hash };
}

/** Wait until the keeper fires `id`; return the fire tx and its ledger. */
async function firedByKeeper(id: Uint8Array, since: number) {
  for (let i = 0; i < 36; i++) {
    await new Promise((ok) => setTimeout(ok, 5_000));
    const r: any = await h.server(net).getEvents({
      startLedger: since,
      filters: [{ type: "contract", contractIds: [dep.hatch_evac] }],
      limit: 200,
    });
    for (const ev of r.events) {
      const t = ev.topic.map((x: any) => scValToNative(x));
      if (t[1] === "fired" && h.hex(t[2]) === h.hex(id))
        return { fire: ev.txHash as string, ledger: ev.ledger as number, keeper: scValToNative(ev.value).keeper };
    }
  }
  throw new Error("keeper did not fire within 3 minutes");
}

// Orders left open by an earlier, interrupted run would withdraw Bob's whole balance first.
{
  const r: any = await h.server(net).getEvents({ startLedger: dep.deployed_ledger, filters: [{ type: "contract", contractIds: [dep.hatch_evac] }], limit: 1000 });
  for (const ev of r.events) {
    const t = ev.topic.map((x: any) => scValToNative(x));
    if (t[1] !== "armed" || scValToNative(ev.value).owner !== bob.publicKey()) continue;
    if ((await h.getEntry(net, bob.publicKey(), t[2])).state === 0) {
      await run(bob, dep.hatch_evac, "cancel", [h.bytes(t[2])]);
      console.log("cancelled leftover order", h.hex(t[2]).slice(0, 8));
    }
  }
}

const scenes: any[] = [];
async function scene(name: string, alarm: () => Promise<h.Alarm>, trigger: () => Promise<{ hash: string; ledger: number } | null>) {
  console.log(`\n▶ ${name}`);
  const a = await alarm();
  const { id, arm: armTx } = await arm(a);
  const quiet = await h.check(net, bob.publicKey(), id);
  console.log("  armed", h.hex(id).slice(0, 8), "alarm now:", quiet[0]);
  await new Promise((ok) => setTimeout(ok, 12_000)); // let the keeper pick it up
  const start = (await h.server(net).getLatestLedger()).sequence;
  const t = await trigger();
  const f = await firedByKeeper(id, start - 1);
  const delay = t ? f.ledger - t.ledger : 0;
  console.log(`  fired by ${f.keeper.slice(0, 5)}… at ledger ${f.ledger}${t ? ` (${delay} ledgers after the trigger)` : ""}`);
  scenes.push({
    scene: name,
    alarm: a.kind,
    order: h.hex(id),
    armedWhileQuiet: !quiet[0],
    arm: link(armTx),
    trigger: t ? link(t.hash) : "already true on testnet",
    fire: link(f.fire),
    ledgersAfterTrigger: t ? delay : null,
  });
}

// Trust: a keeper cannot fire while every alarm is quiet.
{
  console.log("\n▶ trust: a quiet order cannot be fired");
  await run(admin, dep.demo_oracle, "set_price", [h.assetVal(DEMO), h.i128(1_0000000n)]);
  await run(admin, dep.demo_oracle, "set_price", [h.assetVal(DEMO), h.i128(1_0000000n)]);
  const { id, order, arm: armTx } = await arm({ kind: "OracleJump", oracle: dep.demo_oracle, asset: DEMO, maxBps: 5000 });
  const entry = await h.signOrder(net, id, order, bob); // even holding a valid signature
  let refused = "";
  try {
    await h.prepareTrigger(net, keeper.publicKey(), id, entry.toXDR());
  } catch (e: any) {
    refused = String(e.message).match(/Error\(Contract, #\d+\)/)?.[0] ?? String(e.message).slice(0, 80);
  }
  console.log("  refused with", refused);
  await run(bob, dep.hatch_evac, "cancel", [h.bytes(id)]);
  scenes.push({ scene: "trust: quiet order", order: h.hex(id), arm: link(armTx), refused, expected: "Error(Contract, #6) AlarmNotMet" });
}

await scene(
  "A. price manipulation (OracleJump)",
  async () => ({ kind: "OracleJump", oracle: dep.demo_oracle, asset: DEMO, maxBps: 5000 }),
  () => run(admin, dep.demo_oracle, "set_price", [h.assetVal(DEMO), h.i128(100_0000000n)]),
);
await run(admin, dep.demo_oracle, "set_price", [h.assetVal(DEMO), h.i128(1_0000000n)]);

// a fresh oracle per run, so the scene repeats: Bob pins its code, then its admin swaps it
const victim = execFileSync(
  "stellar",
  ["contract", "deploy", "--wasm", "target/wasm32v1-none/release/mock_oracle.wasm", "--source", "hatch-deployer", "--network", "testnet", "--", "--admin", JSON.stringify(admin.publicKey())],
  { stdio: ["ignore", "pipe", "ignore"] },
)
  .toString()
  .trim();
await scene(
  "B. oracle code swapped (CodeChanged)",
  async () => ({ kind: "CodeChanged", contract: victim, wasmHex: await h.wasmHash(net, victim) }),
  async () => {
    const other = cli("stellar contract upload --wasm target/wasm32v1-none/release/hatch_guard.wasm --source hatch-deployer --network testnet");
    return run(admin, victim, "upgrade", [h.bytes(h.unhex(other))]);
  },
);

await scene(
  "C. protocol team flags it (RegistryAlarm)",
  async () => ({ kind: "RegistryAlarm", registry: dep.hatch_registry, protocol: dep.registry_protocol }),
  () =>
    run(watcher, dep.hatch_registry, "set_status", [
      h.sym(dep.registry_protocol),
      h.addr(watcher.publicKey()),
      h.u32(2),
      xdr.ScVal.scvString("demo: compromised"),
    ]),
);
await run(watcher, dep.hatch_registry, "set_status", [
  h.sym(dep.registry_protocol),
  h.addr(watcher.publicKey()),
  h.u32(0),
  xdr.ScVal.scvString("demo over"),
]);

const util = { kind: "Utilization", pool: dep.blend_pool, asset: dep.xlm, maxBps: 9500 } as h.Alarm;
if (await h.alarmNow(net, bob.publicKey(), util)) {
  // the real testnet pool's XLM is already >95% borrowed: arming fires at once
  await scene("D. bank run (Utilization, real testnet pool)", async () => util, async () => null);
} else console.log("\n▶ D skipped: testnet XLM utilization is below 95% right now");

writeFileSync(
  new URL("../docs/results/demo-result.testnet.json", import.meta.url),
  JSON.stringify({ when: new Date().toISOString(), hatch_evac: dep.hatch_evac, scenes }, null, 2) + "\n",
);
console.log("\nwrote docs/results/demo-result.testnet.json");
