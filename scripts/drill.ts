// Fire drill: a real, staged crash on Storm, Hatch's drill-only test pool on testnet.
//
// 1. A drill vault (owner key hatch-drill) holds 50 test XLM in Storm, public rules only.
//    The ai drill uses a second vault (hatch-drill-ai) with the AI exit on and its public price
//    limit set above 100x, so only a proven AI alarm can get it out.
// 2. The script crashes Storm for real: a 100x fake XLM price on Storm's own price feed, the
//    pool frozen by its admin, or (ai) a copy of the YieldBlox attack: a 100x fake price on the
//    collateral, then 1,000 test XLM borrowed against it.
// 3. It does nothing else. Whichever watcher is running must notice and send the exit;
//    the vault checks the reason on-chain and pays only its owner.
// 4. It undoes the crash and appends what happened to drills.testnet.json (the site shows it).
//
// Keys come from the local Stellar CLI config. usage: node scripts/drill.ts price|freeze|ai
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { Keypair, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";

const kind = process.argv[2];
if (kind !== "price" && kind !== "freeze" && kind !== "ai") throw new Error("usage: node scripts/drill.ts price|freeze|ai");
const ai = kind === "ai";
const dep = JSON.parse(readFileSync(new URL("../deployments.testnet.json", import.meta.url), "utf8"));
const A = dep.autopilot;
if (!A.drill?.pool) throw new Error("No Storm pool yet: run npm run deploy:autopilot");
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
const admin = key("hatch-deployer"); // admin of Storm and its price feed
const owner = key(ai ? "hatch-drill-ai" : "hatch-drill");
const XLM = A.tokens.XLM;
const STORM = A.drill.pool;
const U = 10_000_000n;
const DEPOSIT = 50n * U;
const NORMAL = 1_000_000n; // $0.10, what the watcher's upkeep writes
const FILE = new URL("../drills.testnet.json", import.meta.url);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const txUrl = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;

async function call(who: Keypair, id: string, method: string, args: xdr.ScVal[]) {
  const { tx } = await h.prepare(net, who.publicKey(), id, method, args);
  tx.sign(who);
  const r = await h.send(net, tx);
  log(`${method}: ${txUrl(r.hash)}`);
  return r;
}
const read = (id: string, method: string, args: xdr.ScVal[] = []) => h.read(net, owner.publicKey(), id, method, args);
const setPrice = (p: bigint, asset = XLM) => call(admin, A.drill.oracle, "set_price", [h.assetVal({ stellar: asset }), h.i128(p)]);
const USDC = A.tokens.HUSDC;
const req = (t: number, asset: string, amount: bigint) => h.struct({ address: h.addr(asset), amount: h.i128(amount), request_type: h.u32(t) });
const submit = (reqs: xdr.ScVal[]) => call(admin, STORM, "submit", [...Array(3).fill(h.addr(admin.publicKey())), h.vec(reqs)]);

// ---------- the drill vault, funded and quiet ----------
let vault: string | null = await read(A.factory, "vault_of", [h.addr(owner.publicKey()), h.addr(XLM)]);
if (!vault) {
  const pin = await read(A.zk, "current");
  await call(owner, A.factory, "create", [
    h.addr(owner.publicKey()),
    h.addr(XLM),
    h.struct({
      ai_exit: xdr.ScVal.scvBool(ai), // one kind of exit per vault, so the reason is unambiguous
      cooldown: h.u32(720),
      exit_status: h.u32(4),
      max_moves_week: h.u32(3),
      min_gain_bps: h.u32(50),
      min_hold: h.u32(1440),
      model_pin: pin ? h.bytes(pin) : xdr.ScVal.scvVoid(),
      peg_bps: h.u32(0),
      pools: h.vec([h.addr(STORM)]),
      price_jump_bps: h.u32(ai ? 1_000_000 : 5000), // above the drill's 990,000 bps jump, so the public rule stays quiet
      tip: h.i128(1_000_000n),
    }),
  ]);
  vault = await read(A.factory, "vault_of", [h.addr(owner.publicKey()), h.addr(XLM)]);
}
log("drill vault", vault);

// Funded and calm before the crash: a previous drill's undo is itself a price jump, and a
// watcher rightly gets a fresh deposit out until Storm's records look normal again. Only an
// Active vault reports warnings, so deposit, wait, and ask the vault itself.
let deposited = 0n;
for (let i = 0; ; i++) {
  if (i === 10) throw new Error("Storm never looked calm for a minute: is a watcher recording it?");
  const info: any = await read(vault!, "info");
  if (Number(info.phase) === 0) await call(owner, vault!, "deposit", [h.i128(DEPOSIT), h.addr(STORM)]);
  await sleep(60_000);
  const now: any = await read(vault!, "info");
  if (Number(now.phase) === 1 && (await read(vault!, "warning")) == null) {
    deposited = BigInt(await read(vault!, "value"));
    break;
  }
  log("Storm doesn't look calm yet (a watcher took the deposit back out); trying again");
}

// ---------- the crash ----------
const aiAttack = async () => {
  await setPrice(1_000_000_000n, USDC); // $100
  return submit([req(2, USDC, 100n * U), req(4, XLM, 1_000n * U)]); // borrow against 100 fake-priced test USDC
};
const attack = ai ? await aiAttack() : kind === "price" ? await setPrice(NORMAL * 100n) : await call(admin, STORM, "set_status", [h.u32(4)]);
const started = Date.now();
log(ai ? "1,000 XLM is out of Storm. Waiting for a watcher…" : kind === "price" ? "Storm's XLM price is now 100x. Waiting for a watcher…" : "Storm is frozen. Waiting for a watcher…");

// ---------- watch, don't touch ----------
let exit: any = null;
while (!exit && Date.now() - started < 10 * 60_000) {
  await sleep(5_000);
  const r = await srv.getEvents({ startLedger: attack.ledger, filters: [{ type: "contract", contractIds: [vault!] }], limit: 50 } as any);
  for (const e of r.events) {
    const topics = e.topic.map((t) => scValToNative(t));
    if (topics[1] !== "exited") continue;
    const d: any = scValToNative(e.value);
    exit = { tx: e.txHash, ledger: e.ledger, keeper: d.keeper, amount: String(d.amount), remaining: String(d.remaining), reason: Number(d.reason) };
  }
}
if (exit) log(`exited ${Number(exit.amount) / 1e7} XLM, ${exit.ledger - attack.ledger} blocks after the crash, sent by ${exit.keeper}: ${txUrl(exit.tx)}`);
else log("no exit within 10 minutes: recorded as missed");

// ---------- undo ----------
const undo =
  ai
    ? (await submit([req(5, XLM, 1_010n * U), req(3, USDC, 200n * U)]), await setPrice(10_000_000n, USDC)) // Blend caps both at what is owed
    : kind === "price"
    ? await setPrice(NORMAL)
    : (await call(admin, STORM, "set_status", [h.u32(3)]), await call(admin, STORM, "update_status", []));

const drills = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : [];
drills.push({
  kind,
  at: new Date(started).toISOString(),
  vault,
  pool: STORM,
  deposited: String(deposited),
  attack: { tx: attack.hash, ledger: attack.ledger },
  exit,
  undo: { tx: undo.hash },
});
writeFileSync(FILE, JSON.stringify(drills, null, 2) + "\n");
log(`saved to drills.testnet.json (${drills.length} drills)`);
if (!exit) process.exitCode = 1;
