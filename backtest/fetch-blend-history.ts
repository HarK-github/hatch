// Real "normal" history for training the alarm model: every supply, withdraw and
// borrow/repay event of every Blend V2 pool on mainnet over the RPC's retention
// window (~7 days), each pool's current reserve state, and 5-minute price candles
// for each reserve asset from SDF's Horizon.
// usage: node backtest/fetch-blend-history.ts backtest/blend-history.json
import { writeFileSync } from "node:fs";
import { rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";

const out = process.argv[2] ?? "backtest/blend-history.json";
const RPC = "https://mainnet.sorobanrpc.com";
const HORIZON = "https://horizon.stellar.org";
const net: h.Net = { rpcUrl: RPC, passphrase: "Public Global Stellar Network ; September 2015", hatch: "" };
const SOURCE = "GDIDAYNCTXAB2WD7V33B4JQMG7FU4IN4OBJKDLCNTLUIJLWN6AVJX7VL"; // any funded account; reads only
const BLEND_POOL_WASM = "a41fc53d"; // prefix of the Blend V2 pool code hash (see docs/BACKTEST.md)
const KINDS = ["supply", "withdraw", "supply_collateral", "withdraw_collateral", "borrow", "repay"];
const USDC = "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

const srv = new rpc.Server(RPC);
const health: any = await (srv as any).getHealth();
const start = health.oldestLedger + 50;
console.log(`ledgers ${start}..${health.latestLedger}`);

// 1. events
const symB64 = (s: string) => xdr.ScVal.scvSymbol(s).toXDR("base64");
const filters = [
  { type: "contract" as const, topics: KINDS.slice(0, 3).map((k) => [symB64(k), "*", "*"]) },
  { type: "contract" as const, topics: KINDS.slice(3).map((k) => [symB64(k), "*", "*"]) },
];
type Ev = { ledger: number; kind: string; asset: string; tokens: string; shares: string };
const byContract: Record<string, Ev[]> = {};
let cursor: string | undefined;
let n = 0;
for (;;) {
  const req: any = cursor ? { filters, cursor, limit: 2000 } : { filters, startLedger: start, limit: 2000 };
  const r: any = await srv.getEvents(req);
  for (const e of r.events) {
    const topics = e.topic.map((t: any) => scValToNative(t));
    const val = scValToNative(e.value);
    if (!Array.isArray(val) || val.length < 2) continue;
    const c = String(e.contractId);
    (byContract[c] ??= []).push({ ledger: e.ledger, kind: topics[0], asset: String(topics[1]), tokens: String(val[0]), shares: String(val[1]) });
    n++;
  }
  // the RPC scans a limited ledger range per request: follow the cursor to the end
  cursor = r.cursor;
  const scanned = cursor ? Number(BigInt(cursor.split("-")[0]) >> 32n) : health.latestLedger;
  process.stdout.write(`\r${n} events, scanned to ledger ${scanned}`);
  if (!cursor || scanned >= health.latestLedger - 1) break;
}
console.log(`\n${n} matching events from ${Object.keys(byContract).length} contracts`);

// 2. keep Blend V2 pools, read their current state
const pools: any[] = [];
const assets = new Set<string>();
for (const [c, evs] of Object.entries(byContract)) {
  let hash = "";
  try {
    hash = await h.wasmHash(net, c);
  } catch {
    continue;
  }
  if (!hash.startsWith(BLEND_POOL_WASM)) continue;
  const list: string[] = await h.read(net, SOURCE, c, "get_reserve_list", []);
  const reserves: any[] = [];
  for (const a of list) {
    const r = await h.read(net, SOURCE, c, "get_reserve", [h.addr(a)]);
    reserves.push({
      asset: a,
      b_rate: String(r.data.b_rate),
      d_rate: String(r.data.d_rate),
      b_supply: String(r.data.b_supply),
      d_supply: String(r.data.d_supply),
    });
    assets.add(a);
  }
  const cfg = await h.read(net, SOURCE, c, "get_config", []);
  pools.push({ pool: c, status: cfg.status, reserves, events: evs.sort((a, b) => a.ledger - b.ledger) });
  console.log(`pool ${c.slice(0, 8)}: ${list.length} reserves, ${evs.length} events`);
}

// 3. prices: asset → classic code:issuer via the token's name(), then Horizon candles
const lj: any = await (await fetch(`${HORIZON}/ledgers?order=desc&limit=1`)).json();
const latest = lj._embedded.records[0];
const t1 = Date.parse(latest.closed_at);
const t0 = t1 - (latest.sequence - start) * 5000;
async function candles(base: string, counter: string) {
  const part = (p: string, s: string) =>
    s === "native" ? `${p}_asset_type=native` : `${p}_asset_type=${s.split(":")[0].length <= 4 ? "credit_alphanum4" : "credit_alphanum12"}&${p}_asset_code=${s.split(":")[0]}&${p}_asset_issuer=${s.split(":")[1]}`;
  const outc: [number, number][] = [];
  let url = `${HORIZON}/trade_aggregations?${part("base", base)}&${part("counter", counter)}&start_time=${t0}&end_time=${t1}&resolution=300000&limit=200`;
  for (let i = 0; i < 60 && url; i++) {
    const j: any = await (await fetch(url)).json();
    const recs = j._embedded?.records ?? [];
    for (const r of recs) outc.push([Number(r.timestamp), Number(r.close)]);
    url = recs.length === 200 ? j._links.next.href : "";
  }
  return outc;
}
const xlmUsd = await candles("native", USDC);
const prices: Record<string, { name: string; usd: [number, number][] }> = {};
for (const a of assets) {
  let name = "";
  try {
    name = await h.read(net, SOURCE, a, "name", []);
  } catch {
    continue;
  }
  let usd: [number, number][] = [];
  if (name === "native") usd = xlmUsd;
  else if (name === USDC) usd = xlmUsd.map(([t]) => [t, 1]);
  else if (name.includes(":")) {
    const inXlm = await candles(name, "native");
    const xmap = new Map(xlmUsd);
    usd = inXlm.filter(([t]) => xmap.has(t)).map(([t, p]) => [t, p * xmap.get(t)!]);
  }
  prices[a] = { name, usd };
  console.log(`price ${name.split(":")[0]}: ${usd.length} candles`);
}

writeFileSync(
  out,
  JSON.stringify({ start_ledger: start, end_ledger: latest.sequence, t0, t1, pools, prices }) + "\n",
);
console.log(`wrote ${out}`);
