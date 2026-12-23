// Shield drill: a real OpenZeppelin smart wallet keeps test XLM in Storm (Hatch's drill-only
// pool) directly, not in a Hatch vault, with a Hatch shield rule on it.
//
// 1. Sets the wallet up once (owner key hatch-shield): deploy, fund, supply 50 XLM to Storm,
//    add the shield rule (no signer, only Storm, policy hatch_shield).
// 2. Crashes Storm's XLM price 100x and does nothing else: a watcher must notice, arm the
//    shield and send the withdrawal; the wallet's own check runs the policy.
// 3. Undoes the crash and appends what happened to drills.testnet.json.
//
// Keys come from the local Stellar CLI config. usage: node scripts/shield.ts
import { execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { Address, Keypair, Operation, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";

const DEP = new URL("../deployments.testnet.json", import.meta.url);
const dep = JSON.parse(readFileSync(DEP, "utf8"));
const A = dep.autopilot;
if (!A.shield || !A.wasm?.hatch_wallet) throw new Error("No shield yet: run npm run deploy:autopilot");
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
const owner = key("hatch-shield");
const XLM = A.tokens.XLM;
const STORM = A.drill.pool;
const U = 10_000_000n;
const NORMAL = 1_000_000n;
const FILE = new URL("../drills.testnet.json", import.meta.url);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const txUrl = (x: string) => `https://stellar.expert/explorer/testnet/tx/${x}`;
const read = (id: string, m: string, args: xdr.ScVal[] = []) => h.read(net, owner.publicKey(), id, m, args);

async function send(tx: any, who: Keypair, label: string) {
  tx.sign(who);
  const r = await h.send(net, tx);
  log(`${label}: ${txUrl(r.hash)}`);
  return r;
}
const call = async (who: Keypair, id: string, m: string, args: xdr.ScVal[]) => send((await h.prepare(net, who.publicKey(), id, m, args)).tx, who, m);
const asWallet = async (wallet: string, id: string, m: string, args: xdr.ScVal[]) =>
  send(await h.prepareAsWallet(net, owner.publicKey(), wallet, id, m, args), owner, `wallet ${m}`);
const setPrice = (p: bigint) => call(admin, A.drill.oracle, "set_price", [h.assetVal({ stellar: XLM }), h.i128(p)]);
const balance = async (who: string) => BigInt(await read(XLM, "balance", [h.addr(who)]));
const req = (t: number, amount: bigint) => h.struct({ address: h.addr(XLM), amount: h.i128(amount), request_type: h.u32(t) });

// ---------- 1. the wallet ----------
let wallet: string | undefined = A.shield_wallet;
if (!wallet) {
  const salt = randomBytes(32);
  const tx = new TransactionBuilder(await srv.getAccount(owner.publicKey()), { fee: "1000000", networkPassphrase: net.passphrase })
    .addOperation(
      Operation.createCustomContract({ address: new Address(owner.publicKey()), wasmHash: Buffer.from(A.wasm.hatch_wallet, "hex"), salt, constructorArgs: [h.addr(owner.publicKey())] }),
    )
    .setTimeout(120)
    .build();
  const sim = await srv.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const r = await send(rpc.assembleTransaction(tx, sim).build(), owner, "create wallet");
  wallet = Address.fromScVal(r.result!).toString();
  A.shield_wallet = wallet;
  writeFileSync(DEP, JSON.stringify(dep, null, 2) + "\n");
}
log("smart wallet", wallet);

const rules = Number(await read(wallet, "get_context_rules_count"));
let rule: number | undefined = A.shield_rule;
if (rule === undefined) {
  const params = h.struct({ asset: h.addr(XLM), exit_status: h.u32(4), pool: h.addr(STORM), price_jump_bps: h.u32(5000) });
  const policies = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: h.addr(A.shield), val: params })]);
  const r = await asWallet(wallet, wallet, "add_context_rule", [
    xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("CallContract"), h.addr(STORM)]),
    xdr.ScVal.scvString("hatch shield"),
    xdr.ScVal.scvVoid(),
    xdr.ScVal.scvVec([]),
    policies,
  ]);
  rule = Number((scValToNative(r.result!) as any).id);
  A.shield_rule = rule;
  writeFileSync(DEP, JSON.stringify(dep, null, 2) + "\n");
}
log(`shield rule ${rule} (wallet has ${rules} rules)`);

// ---------- funded and calm before the crash ----------
const position = async () => {
  const [res, pos]: any = await Promise.all([read(STORM, "get_reserve", [h.addr(XLM)]), read(STORM, "get_positions", [h.addr(wallet!)])]);
  return (BigInt(pos.supply?.[String(res.config.index)] ?? 0) * BigInt(res.data.b_rate)) / 1_000_000_000_000n;
};
let deposited = 0n;
for (let i = 0; ; i++) {
  if (i === 10) throw new Error("Storm never looked calm for a minute: is a watcher recording it?");
  if ((await position()) < 10n * U) {
    if ((await balance(wallet)) < 50n * U) await call(owner, XLM, "transfer", [h.addr(owner.publicKey()), h.addr(wallet), h.i128(50n * U)]);
    await asWallet(wallet, wallet, "execute", [h.addr(STORM), xdr.ScVal.scvSymbol("submit"), xdr.ScVal.scvVec([h.addr(wallet), h.addr(wallet), h.addr(wallet), h.vec([req(0, 50n * U)])])]);
  }
  await sleep(60_000);
  if ((await position()) >= 10n * U && (await read(A.shield, "warning", [h.addr(wallet), h.u32(rule)])) == null) {
    deposited = await position();
    break;
  }
  log(`check ${i + 1}: Storm doesn't look calm yet`); // (a watcher took it back out); trying again");
}
log(`${Number(deposited) / 1e7} XLM in Storm from the smart wallet, shield on`);

// ---------- the crash ----------
const before = await balance(wallet);
const attack = await setPrice(NORMAL * 100n);
const started = Date.now();
log("Storm's XLM price is now 100x. Waiting for a watcher…");

// ---------- watch, don't touch ----------
let exit: any = null;
while (!exit && Date.now() - started < 10 * 60_000) {
  await sleep(5_000);
  if ((Date.now() - started) % 30_000 < 5_000) log(`shield warning now: ${await read(A.shield, "warning", [h.addr(wallet!), h.u32(rule)]).catch((e: any) => `unreadable (${e})`)}`);
  // Blend's withdraw event: topics [withdraw, asset, from]
  // a failed read must not stop the watch: the price is put back after it
  const r: any = await srv.getEvents({ startLedger: attack.ledger, filters: [{ type: "contract", contractIds: [STORM] }], limit: 100 } as any).catch((err) => (log(`couldn't read events: ${err}`), { events: [] }));
  for (const e of r.events) {
    const t = e.topic.map((x) => scValToNative(x));
    if (t[0] !== "withdraw" || t[2] !== wallet) continue;
    const sender = await fetch(`https://horizon-testnet.stellar.org/transactions/${e.txHash}`).then((r) => r.json()).then((j: any) => j.source_account ?? null, () => null);
    exit = { tx: e.txHash, ledger: e.ledger, amount: String((await balance(wallet)) - before), remaining: String(await position()), keeper: sender };
  }
}
if (exit) log(`${Number(exit.amount) / 1e7} XLM back in the wallet ${exit.ledger - attack.ledger} blocks after the crash, sent by ${exit.keeper}: ${txUrl(exit.tx)}`);
else log("no exit within 10 minutes: recorded as missed");
const undo = await setPrice(NORMAL);

const drills = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : [];
drills.push({ kind: "shield", at: new Date(started).toISOString(), wallet, pool: STORM, deposited: String(deposited), attack: { tx: attack.hash, ledger: attack.ledger }, exit, undo: { tx: undo.hash } });
writeFileSync(FILE, JSON.stringify(drills, null, 2) + "\n");
log(`saved to drills.testnet.json (${drills.length} drills)`);
if (!exit) process.exitCode = 1;
