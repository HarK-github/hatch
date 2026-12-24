#!/usr/bin/env node
// The Hatch app in a terminal (testnet).
//   npm run tui                       pools, watchers, track record
//   npm run tui -- G...               also that wallet's vault, view only
//   npm run tui -- --key my-key       a Stellar CLI key: deposit and withdraw too
// Piped or redirected, it prints every tab once and exits.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { emitKeypressEvents } from "node:readline";
import { Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";
import { clean, draw, press, TABS, type Event, type State } from "./tui-screen.ts";

const json = (f: string) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));
const A = json("deployments.testnet.json").autopilot;
const net: h.Net = { ...h.TESTNET, rpcUrl: process.env.HATCH_RPC ?? h.TESTNET.rpcUrl, hatch: "" };
const HORIZON = "https://horizon-testnet.stellar.org";
const WATCHED: string[] = [...A.pools, A.drill.pool];
const read = (c: string, m: string, args: xdr.ScVal[] = []) => h.read(net, A.reader, c, m, args);
const safe = <T>(p: Promise<T>) => p.catch(() => null);

const args = process.argv.slice(2);
let signer: Keypair | null = null;
let me = "";
/** A key from the Stellar CLI, by name; the secret never leaves this process. */
const loadKey = (name: string) => {
  try {
    return Keypair.fromSecret(execFileSync("stellar", ["keys", "show", name], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim());
  } catch {
    return null;
  }
};
if (args[0] === "--key" && args[1]) {
  signer = loadKey(args[1]);
  if (!signer) {
    console.error(`Couldn't read the key "${args[1]}" from the Stellar CLI. See your keys with: stellar keys ls`);
    process.exit(1);
  }
  me = signer.publicKey();
} else if (args.length) {
  if (!/^G[A-Z2-7]{55}$/.test(args[0])) {
    console.error("Usage: npm run tui -- [G... address | --key <Stellar CLI key name>]");
    process.exit(1);
  }
  me = args[0];
}

const s: State = {
  tab: 0, coin: "XLM", me, canSign: !!signer, names: A.pool_names, pools: null, vault: undefined, balance: null, events: null,
  watch: null, drills: json("drills.testnet.json"),
  replay: json("backtest/yieldblox-autopilot.json").people.map((p: any) => ({ reason: p.reason.startsWith("model") ? "AI alarm alone" : "Public price rule", lead: p.lead_ledgers, deposited: p.deposited, received: p.received })), ask: null, note: null, busy: "", updatedAt: 0, failed: false,
};

// ---------- reading the chain ----------

/** Every vault event of the last ~6 days, read once and then only what's new. */
const events: (Event & { vault: string })[] = [];
let cursor: string | undefined;
let scanning: Promise<void> | null = null;
/** Overlapping refreshes share one scan, or they'd add the same events twice. */
const newEvents = (latest: number) => (scanning ??= scanEvents(latest).finally(() => (scanning = null)));
async function scanEvents(latest: number) {
  const filters = [{ type: "contract", topics: [[h.sym("hatch").toXDR("base64"), "**"]] }];
  // the RPC scans up to 10k ledgers a call: follow the cursor to the end
  for (let i = 0; i < 40; i++) {
    const r: any = await h.server(net).getEvents((cursor ? { filters, cursor, limit: 1000 } : { filters, startLedger: Math.max(A.deployed_ledger, latest - 110_000), limit: 1000 }) as any);
    for (const e of r.events) events.unshift({ vault: String(e.contractId), kind: String(scValToNative(e.topic[1])), ledger: e.ledger, tx: e.txHash, d: scValToNative(e.value) });
    cursor = r.cursor;
    if (!cursor || Number(BigInt(cursor.split("-")[0]) >> 32n) >= r.latestLedger - 1) return;
  }
}

async function vaultIds(): Promise<string[]> {
  const out: string[] = [];
  for (const f of [A.factory, ...A.old_factories])
    for (let start = 0; ; start += 50) {
      const page: string[] = await read(f, "vaults", [h.u32(start), h.u32(50)]);
      out.push(...page);
      if (page.length < 50) break;
    }
  return out;
}

async function loadPool(id: string, asset: string, latest: number) {
  const [live, cfg, last, review, rate] = await Promise.all([
    safe(read(A.memory, "live", [h.addr(id)])),
    safe(read(id, "get_config")),
    safe(read(A.memory, "latest", [h.addr(id)])),
    read(A.review, "latest", [h.addr(id)]).catch(() => undefined),
    h.earnedRate(net, A.reader, A.memory, id, asset),
  ]);
  const r = live?.reserves[live.assets.indexOf(asset)];
  const worth = (shares: any, per: any) => Number((BigInt(shares) * BigInt(per)) / 10n ** 12n);
  return {
    id, name: A.pool_names[id], status: cfg ? Number(cfg.status) : null, bps: rate.bps, hours: rate.hours,
    supplied: r ? worth(r.b_supply, r.b_rate) : 0, borrowed: r ? worth(r.d_supply, r.d_rate) : 0,
    recordedAgo: last?.ledger ? Math.max(0, latest - Number(last.ledger)) * 5 : null,
    review: review ? { verdict: Number(review.verdict), note: String(review.note) } : review === undefined ? undefined : null,
  };
}

async function loadVault(who: string, asset: string): Promise<State["vault"]> {
  // a failed read must not look like "no vault", so errors go up
  for (const f of [A.factory, ...A.old_factories]) {
    const id = await read(f, "vault_of", [h.addr(who), h.addr(asset)]);
    if (!id) continue;
    const [info, value, warning] = await Promise.all([
      read(id, "info"),
      safe(read(id, "value")),
      read(id, "warning").then((w) => (w == null ? null : Number(w))).catch(() => undefined),
    ]);
    return { id, phase: Number(info.phase), pool: info.pool ?? null, value: value == null ? null : BigInt(value), warning, rules: info.rules, canExitNow: "exit_start" in info };
  }
  return null;
}

let watchers: number | null = null;
let watchersAt = 0;
let loads = 0;
/** Read everything again. A newer load (another coin or wallet) makes this one's result void. */
async function load() {
  const mine = ++loads;
  const { coin, me: who } = s;
  const asset: string = coin === "XLM" ? A.tokens.XLM : A.tokens.HUSDC;
  try {
    const latest = (await h.server(net).getLatestLedger()).sequence;
    const ids: string[] = coin === "XLM" ? A.pools : [A.pool_harbor, A.pool_meadow]; // Blend's own pool lends another test USDC
    const show = (x: Partial<State>) => mine === loads && Object.assign(s, x);
    const jobs = [
      Promise.all(ids.map((id) => loadPool(id, asset, latest))).then((pools) => show({ pools })),
      who ? loadVault(who, asset).then((vault) => show({ vault })) : null,
      who ? safe(read(asset, "balance", [h.addr(who)])).then((b) => show({ balance: b == null ? null : BigInt(b) })) : null,
      loadWatch(latest).then((watch) => show({ watch })),
    ];
    await Promise.all(jobs);
    show({ events: s.vault ? events.filter((e) => e.vault === s.vault!.id) : [], updatedAt: Date.now(), failed: false });
  } catch {
    if (mine === loads) s.failed = true;
  }
}

async function loadWatch(latest: number) {
  const [vaults] = await Promise.all([vaultIds(), newEvents(latest)]);
  if (Date.now() - watchersAt > 5 * 60_000) {
    const seen = await safe(h.pokeLedgers(net, A.reader, A.memory, WATCHED).then((l) => h.watchersAt(HORIZON, A.memory, l)));
    if (seen) [watchers, watchersAt] = [seen.size, Date.now()];
  }
  const pools = await Promise.all(
    WATCHED.map(async (p) => {
      const [cfg, last] = await Promise.all([safe(read(p, "get_config")), safe(read(A.memory, "latest", [h.addr(p)]))]);
      return { name: A.pool_names[p], status: cfg ? Number(cfg.status) : null, recordedAgo: last?.ledger ? Math.max(0, latest - Number(last.ledger)) * 5 : null };
    }),
  );
  const nm = (id: string) => String(A.pool_names[id] ?? id.slice(0, 6)).replace(/ \(.*\)$/, "");
  const recent = events
    .filter((e) => vaults.includes(e.vault) && (e.kind === "moved" || (e.kind === "exited" && Number(e.d.reason) !== 7))) // 7: the owner took it out
    .slice(0, 4)
    .reverse()
    .map((e) => `block ${e.ledger} ${e.kind === "moved" ? `a vault moved to ${nm(e.d.to)}` : `a vault left ${nm(e.d.pool)}`}`);
  const shields = Number((await safe(read(A.shield, "count"))) ?? 0);
  return { net: "testnet", me: "", round: latest, shields, live: pools.some((p) => p.recordedAgo != null && p.recordedAgo < 600), watchers, vaults: vaults.length, withMoney: null, pools, recent };
}

// ---------- sending ----------

async function submit(what: string, contract: string, method: string, a: xdr.ScVal[]) {
  s.busy = "Checking with Stellar…";
  s.note = null;
  let hash = "";
  try {
    const { tx } = await h.prepare(net, signer!.publicKey(), contract, method, a);
    tx.sign(signer!);
    hash = Buffer.from(tx.hash()).toString("hex");
    s.busy = "Sent. Waiting for Stellar to confirm (about 5 seconds)…";
    await h.send(net, tx);
    s.note = { text: what, bad: false, tx: hash };
  } catch (e: any) {
    const m = String(e?.message ?? e);
    if (!hash) s.note = { text: `Not sent, nothing moved. ${clean(m.match(/Error\(Contract, #\d+\)/)?.[0] ?? m).slice(0, 120)}`, bad: true };
    else if (/^(tx|send) failed/.test(m)) s.note = { text: "Stellar refused it. Nothing moved.", bad: true, tx: hash };
    // it was sent, so it may still land: never invite a blind retry
    else s.note = { text: "No answer from Stellar yet. It may still go through, so check it before you try again.", bad: true, tx: hash };
  }
  s.busy = "";
  await load();
}

// ---------- run ----------

if (!process.stdout.isTTY || !process.stdin.isTTY) {
  await load();
  for (s.tab = 0; s.tab < TABS.length; s.tab++) console.log(draw(s, Date.now(), 0, 200, false).slice(1, -1).join("\n") + "\n");
  process.exit(s.failed ? 1 : 0);
}

const out = process.stdout;
const color = !process.env.NO_COLOR;
out.write("\x1b[?1049h\x1b[?25l\x1b[?7l"); // own screen, no cursor, cut long lines
process.on("exit", () => out.write("\x1b[?7h\x1b[?25h\x1b[?1049l"));
process.on("SIGTERM", () => process.exit(0));
let last = "";
let t = 0;
const paint = () => {
  const frame = draw(s, Date.now(), t, out.rows || 24, color).join("\x1b[K\r\n");
  if (frame !== last) out.write(`\x1b[H${frame}\x1b[K\x1b[J`); // only when it changed, so text stays selectable
  last = frame;
};
setInterval(() => {
  t++;
  paint();
}, 200);
out.on("resize", () => ((last = ""), paint()));
setInterval(() => s.busy || load(), 30_000);

emitKeypressEvents(process.stdin);
process.stdin.setRawMode(true);
process.stdin.on("keypress", (str: string | undefined, k: any) => {
  const key = k?.ctrl && k.name === "c" ? "ctrl+c" : (k?.name === "enter" ? "return" : (k?.name ?? str ?? ""));
  const act = press(s, key, k?.ctrl || k?.meta || key === "return" || key === "tab" ? "" : (str ?? ""));
  if (act?.kind === "quit") process.exit(0);
  else if (act?.kind === "key") {
    const kp = loadKey(act.name);
    if (!kp) s.note = { text: `Couldn't read the key "${act.name}" from the Stellar CLI. See your keys with: stellar keys ls`, bad: true };
    else {
      signer = kp;
      Object.assign(s, { me: kp.publicKey(), canSign: true, vault: undefined, events: null, balance: null, note: { text: `Using ${act.name} (${kp.publicKey().slice(0, 6)}…). You can deposit and withdraw now.`, bad: false } });
      load();
    }
  }
  else if (act?.kind === "refresh" || act?.kind === "reload") {
    s.canSign = signer?.publicKey() === s.me; // only the key's own wallet can sign
    load();
  }
  else if (act?.kind === "deposit")
    submit(`Done: ${Number(act.amount) / 1e7} ${s.coin} is in your vault.`, s.vault!.id, "deposit", [h.i128(act.amount), s.vault!.pool ? xdr.ScVal.scvVoid() : h.addr(act.pool)]);
  else if (act?.kind === "withdraw")
    submit(`Done: the withdrawal went through. If the pool was short of cash, ${s.vault!.canExitNow ? "watchers send the rest" : "take out the rest later: this older vault leaves it in the pool"}.`, s.vault!.id, s.vault!.canExitNow ? "exit_now" : "withdraw", s.vault!.canExitNow ? [] : [h.i128(h.I128_MAX)]);
  paint();
});
load();
paint();
