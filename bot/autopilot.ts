// Hatch Autopilot watcher. Anyone can run one (tier 0); several at once are safe,
// because every vault checks every rule itself and pays only its owner.
//
//   HATCH_BOT_KEY=hatch-watcher node bot/autopilot.ts      (key from the Stellar CLI)
//   HATCH_BOT_SECRET=S... node bot/autopilot.ts
//
// Each round (one ledger, ~5 s) it:
//   - records pool snapshots in the memory contract (every POKE_EVERY ledgers, and
//     at once when the live data looks like an attack)
//   - for every vault: finishes partial exits, exits on a public warning, moves to a
//     better-paying pool on the owner's list
//   - tier 1, only with the private model files (HATCH_MODEL_DIR, default zk/secret):
//     scores each pool live, and on an alarm proves it and exits the vaults that allow it
//   - tier 2, only when signed in to the Claude API: reviews each pool every hour and
//     signs the verdict on-chain (needs the reviewer key, HATCH_REVIEWER_KEY)
//   - testnet only: keeps Hatch's test price feed fresh, signed by its admin key
//     (HATCH_ORACLE_SECRET, or HATCH_ORACLE_KEY as a Stellar CLI key name; Blend refuses prices older than a day)
//   - HATCH_HEARTBEAT=<file>: touches the file after every good round, so a container can tell it stalled
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";
import { decide, isExpectedRevert, isHealthyRound, rotate, stepToward, urgency, type Action, type VaultView } from "./decide.ts";
import { screen, type WatchState } from "./screen.ts";
import { tmpdir } from "node:os";
import { factsHash, review, REVIEW_MODEL, reviewerEnabled, VERDICTS } from "./review.ts";

const execFileAsync = promisify(execFile);
const dep = JSON.parse(readFileSync(process.env.HATCH_DEPLOYMENTS ?? new URL("../deployments.testnet.json", import.meta.url), "utf8"));
const A = dep.autopilot;
const isMainnet = dep.network === "mainnet";
const netCfg = isMainnet ? h.MAINNET : h.TESTNET;
const EXPLORER = isMainnet ? "https://stellar.expert/explorer/public" : "https://stellar.expert/explorer/testnet";
if (!A?.factory) throw new Error(`Autopilot is not deployed yet on ${dep.network ?? "testnet"}: run ${isMainnet ? "npm run deploy:mainnet" : "npm run deploy:autopilot"}`);
if (!A.pools?.length) throw new Error(`No pools configured in deployments file for ${dep.network ?? "testnet"}`);
const rpcs = [
  process.env.HATCH_RPC ?? netCfg.rpcUrl,
  ...(process.env.HATCH_RPC_FALLBACK ?? "").split(",").map((s) => s.trim()).filter(Boolean),
];
let rpcIdx = 0;
const keyFrom = (secretVar: string, keyVar: string, fallback?: string) => {
  const name = process.env[keyVar] ?? fallback;
  const s = process.env[secretVar] ?? (name ? execFileSync("stellar", ["keys", "show", name]).toString().trim() : null);
  return s ? Keypair.fromSecret(s) : null;
};
const bot = keyFrom("HATCH_BOT_SECRET", "HATCH_BOT_KEY");
if (!bot) throw new Error("set HATCH_BOT_SECRET or HATCH_BOT_KEY");
const me = bot.publicKey();

const MODEL_DIR = process.env.HATCH_MODEL_DIR ?? fileURLToPath(new URL("../zk/secret", import.meta.url));
const REVIEWS_DIR = process.env.HATCH_REVIEWS_DIR ?? fileURLToPath(new URL("./reviews", import.meta.url));
const ZK_BIN = fileURLToPath(new URL(`../zk/target/release/hatch-zk${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
const tier1 = existsSync(`${MODEL_DIR}/pk.bin`) && existsSync(ZK_BIN);
const tier2 = reviewerEnabled() && (process.env.HATCH_REVIEWER_SECRET || process.env.HATCH_REVIEWER_KEY);
const reviewer = tier2 ? keyFrom("HATCH_REVIEWER_SECRET", "HATCH_REVIEWER_KEY") : null;
// Testnet only: never overwrite an oracle on mainnet
const oracleAdmin = !isMainnet && A.oracle && (process.env.HATCH_ORACLE_SECRET || process.env.HATCH_ORACLE_KEY) ? keyFrom("HATCH_ORACLE_SECRET", "HATCH_ORACLE_KEY") : null;
const POKE_EVERY = 12; // ~1 minute while calm
const MOVE_CHECK_EVERY = 60; // ~5 minutes
const REVIEW_EVERY_MS = 60 * 60_000;
const ORACLE_EVERY_MS = 60 * 60_000;
// real XLM/USD: the last hourly close of XLM/USDC (Circle) on Stellar's own exchange, on mainnet
const MARKET_XLM_URL =
  "https://horizon.stellar.org/trade_aggregations?base_asset_type=native&counter_asset_type=credit_alphanum4&counter_asset_code=USDC&counter_asset_issuer=GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN&resolution=3600000&order=desc&limit=1";
const DRILL_XLM = 1_000_000n; // Storm stays at a fixed $0.10: fire drills crash and restore it
const RETRY_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

// In a terminal the watcher draws a live screen (bot/screen.ts); elsewhere (Docker logs) it prints
// lines, and writes its state to a file that `node bot/view.ts` animates.
const TTY = Boolean(process.stdout.isTTY) && !process.env.HATCH_PLAIN;
const STATUS_FILE = process.env.HATCH_STATUS ?? path.join(tmpdir(), "hatch-watcher.json");
const view: WatchState = { net: isMainnet ? "mainnet" : "testnet", me: "", round: 0, live: false, watchers: null, vaults: 0, withMoney: null, pools: [], recent: [] };
const QUIET = /^(poke |test price feed|rpc:|tier 0|autopilot watcher)/; // routine or shown in the header
const log = (...a: unknown[]) => {
  const line = [new Date().toISOString().slice(11, 19), ...a].join(" ");
  if (!QUIET.test(String(a[0] ?? ""))) view.recent = [...view.recent, line.length > 100 ? line.slice(0, 99) + "…" : line].slice(-8);
  if (!TTY) console.log(line);
};
let roundUnexpectedErrors = 0;
let consecutiveFailedRounds = 0;

async function withRpc<T>(fn: (n: h.Net) => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < rpcs.length; i++) {
    const idx = (rpcIdx + i) % rpcs.length;
    try {
      const out = await fn({ rpcUrl: rpcs[idx], passphrase: netCfg.passphrase, hatch: dep.hatch_evac ?? "" });
      rpcIdx = idx;
      return out;
    } catch (e: any) {
      lastErr = e;
      const msg = String(e?.message ?? e);
      // don't rotate RPC on deterministic contract simulation errors
      if (/Error\(Contract,|HostError:/i.test(msg) || i === rpcs.length - 1) throw e;
      log(`rpc ${rpcs[idx]} failed (${msg.slice(0, 60)}), trying fallback`);
    }
  }
  throw lastErr;
}

const read = (c: string, m: string, args: xdr.ScVal[]) => withRpc((n) => h.read(n, me, c, m, args));
async function send(contract: string, method: string, args: xdr.ScVal[], who = bot!) {
  return withRpc(async (n) => {
    const { tx } = await h.prepare(n, who.publicKey(), contract, method, args);
    tx.sign(who);
    return h.send(n, tx);
  });
}
/** Simulate first: a call the contract would refuse costs nothing. */
async function trySend(label: string, contract: string, method: string, args: xdr.ScVal[]) {
  try {
    const r = await send(contract, method, args);
    log(`${label}: ${EXPLORER}/tx/${r.hash}`);
    return r;
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (!isExpectedRevert(msg)) roundUnexpectedErrors++;
    log(`${label}: not now (${msg.match(/Error\([^)]*\)/)?.[0] ?? msg.slice(0, 80)})`);
    return null;
  }
}
const zk = async (args: string[]) => {
  try {
    const { stdout } = await execFileAsync(ZK_BIN, args, { maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, out: String(stdout) };
  } catch (e: any) {
    return { ok: false, out: String(e?.stdout ?? "") };
  }
};
const i64s = (xs: (number | bigint)[]) => h.vec(xs.map((x) => nativeToScVal(BigInt(x), { type: "i64" })));
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
// Phase is a numbered enum on-chain (0 Idle, 1 Active, 2 Exiting)
const phaseOf = (p: any): VaultView["phase"] => (typeof p === "number" ? (["Idle", "Active", "Exiting"] as const)[p] : Array.isArray(p) ? p[0] : p);

let cachedModel: { at: number; hash: string } | null = null;
async function currentModel(): Promise<string> {
  if (cachedModel && Date.now() - cachedModel.at < 60_000) return cachedModel.hash;
  const raw = await read(A.zk, "current", []).catch(() => null);
  const hash = raw ? Buffer.from(raw).toString("hex") : A.model;
  cachedModel = { at: Date.now(), hash };
  return hash;
}

const lastPoke: Record<string, number> = {};
const prevSnapLedger: Record<string, number> = {};
function recordSnap(pool: string, ledger: number | undefined) {
  if (!ledger) return;
  if (lastPoke[pool] && lastPoke[pool] < ledger) prevSnapLedger[pool] = lastPoke[pool];
  lastPoke[pool] = ledger;
}
async function poke(pool: string, ledger: number, force = false) {
  if (!force && ledger < (lastPoke[pool] ?? 0) + POKE_EVERY) return;
  const prev = lastPoke[pool];
  const r = await trySend(`poke ${A.pool_names?.[pool] ?? pool.slice(0, 6)}`, A.memory, "poke", [h.addr(pool)]);
  if (r) {
    if (prev && prev < ledger) prevSnapLedger[pool] = prev;
    lastPoke[pool] = ledger;
  }
}

/** Tier 1: is the private model alarmed on this pool/asset right now? */
async function liveAlarm(pool: string, asset: string) {
  if (!tier1) return false;
  const f = await read(A.memory, "live_features", [h.addr(pool), h.addr(asset)]).catch(() => null);
  if (!f) return false;
  const r = await zk(["score", `${MODEL_DIR}/model.json`, f.map(String).join(",")]);
  return r.ok && JSON.parse(r.out).alarm === true;
}

/** Store the live state, prove the alarm on a stored snapshot pair, return the proof argument. */
async function proveAlarm(pool: string, asset: string, ledger: number) {
  const before = await read(A.memory, "latest", [h.addr(pool)]).catch(() => null);
  if (before?.ledger) recordSnap(pool, Number(before.ledger));
  await poke(pool, ledger, true);
  const after = await read(A.memory, "latest", [h.addr(pool)]).catch(() => null);
  if (!after?.ledger) return null;
  const to = Number(after.ledger);
  // If another watcher poked on the exact same ledger, fall back to the previously seen stored snapshot.
  let from = before?.ledger && Number(before.ledger) < to ? Number(before.ledger) : prevSnapLedger[pool];
  if (!from || from >= to) return null;
  const f: bigint[] = await read(A.memory, "pair", [h.addr(pool), h.addr(asset), h.u32(from), h.u32(to)]).catch(() => null);
  if (!f) return null;
  const r = await zk(["prove", `${MODEL_DIR}/model.json`, MODEL_DIR, f.map(String).join(",")]);
  if (!r.ok) return null; // the stored pair doesn't alarm (the live one moved on)
  const p = JSON.parse(r.out).proof;
  const model = await currentModel();
  return h.struct({
    features: i64s(f),
    from: h.u32(from),
    model: bytes(model),
    proof: h.struct({ a: bytes(p.a), b: bytes(p.b), c: bytes(p.c) }),
    to: h.u32(to),
  });
}

/** Every vault, from the current factory and the older ones (their vaults keep the old code). */
async function vaults(): Promise<string[]> {
  const out: string[] = [];
  for (const f of [A.factory, ...(A.old_factories ?? [])])
    for (let start = 0; ; start += 50) {
      const page: string[] = await read(f, "vaults", [h.u32(start), h.u32(50)]);
      out.push(...page);
      if (page.length < 50) break;
    }
  return out;
}

/** Tier 2: the facts the reviewer reads, all public and on-chain. */
async function poolFacts(pool: string) {
  const [live, latest, cfg, hash] = await Promise.all([
    read(A.memory, "live", [h.addr(pool)]),
    read(A.memory, "latest", [h.addr(pool)]),
    read(pool, "get_config", []),
    withRpc((n) => h.wasmHash(n, pool)),
  ]);
  const names: Record<string, string> = Object.fromEntries(Object.entries(A.tokens ?? {}).map(([k, v]) => [v as string, k]));
  const reserves = (live?.assets ?? []).map((a: string, i: number) => {
    const r = live.reserves[i];
    const supplied = (BigInt(r.b_supply) * BigInt(r.b_rate)) / 10n ** 12n;
    const borrowed = (BigInt(r.d_supply) * BigInt(r.d_rate)) / 10n ** 12n;
    const was = latest?.reserves?.[i];
    return {
      asset: names[a] ?? a,
      supplied: Number(supplied) / 1e7,
      borrowed: Number(borrowed) / 1e7,
      utilization_pct: supplied > 0n ? Number((borrowed * 10000n) / supplied) / 100 : 0,
      price: Number(r.price) / 1e7,
      price_change_pct_since_snapshot: was && Number(was.price) > 0 ? ((Number(r.price) - Number(was.price)) / Number(was.price)) * 100 : null,
    };
  });
  return {
    pool,
    name: A.pool_names?.[pool] ?? pool,
    ledger: live?.ledger,
    snapshot_ledger: latest?.ledger ?? null,
    status: cfg.status,
    code_hash: hash,
    code_is_blend_v2: A.wasm?.pool ? hash === A.wasm.pool : hash.startsWith("a41fc53d"),
    reserves,
  };
}

const lastReview: Record<string, { at: number; verdict: number; signed: number; pendingRetry: boolean }> = {};
async function reviewPools() {
  if (!reviewer) return;
  mkdirSync(REVIEWS_DIR, { recursive: true });
  for (const pool of A.pools) {
    const prev = lastReview[pool];
    const wait = prev?.pendingRetry ? RETRY_MS : REVIEW_EVERY_MS;
    if (Date.now() < (prev?.at ?? 0) + wait) continue;
    const facts = await poolFacts(pool).catch(() => null);
    if (!facts) continue;
    const v = await review(facts);
    if (!v) {
      lastReview[pool] = { at: Date.now(), verdict: prev?.verdict ?? -1, signed: prev?.signed ?? 0, pendingRetry: true };
      continue;
    }
    const digest = factsHash(facts);
    writeFileSync(path.join(REVIEWS_DIR, `${digest.toString("hex")}.json`), JSON.stringify({ facts, verdict: v, model: REVIEW_MODEL }, null, 2));
    const due = !prev || prev.verdict !== v.verdict || prev.pendingRetry || Date.now() >= prev.signed + DAY_MS;
    if (!due) {
      lastReview[pool] = { ...prev, at: Date.now(), pendingRetry: false };
      continue;
    }
    const r = await send(A.review, "review", [h.addr(pool), h.u32(v.verdict), xdr.ScVal.scvBytes(digest), xdr.ScVal.scvString(v.note)], reviewer).catch((e) => {
      roundUnexpectedErrors++;
      log("review not signed:", e?.message ?? e);
      return null;
    });
    if (r) {
      lastReview[pool] = { at: Date.now(), verdict: v.verdict, signed: Date.now(), pendingRetry: false };
      log(`review ${facts.name}: ${VERDICTS[v.verdict]} — ${v.note}`);
    } else {
      lastReview[pool] = { at: Date.now(), verdict: prev?.verdict ?? -1, signed: prev?.signed ?? 0, pendingRetry: true };
    }
  }
}

let nextOracleAt = 0;
async function oracleUpkeep() {
  if (!oracleAdmin || Date.now() < nextOracleAt) return;
  let ok = true;
  // Harbor and Meadow follow the real XLM price, 5% a refresh at most (the smallest rule is a 20% jump)
  const market = await fetch(MARKET_XLM_URL, { signal: AbortSignal.timeout(10_000) })
    .then((r) => r.json())
    .then((j: any) => BigInt(Math.round(Number(j._embedded.records[0].close) * 1e7)))
    .catch(() => null);
  const now = await read(A.oracle, "lastprice", [h.assetVal({ stellar: A.tokens.XLM })]).then((p: any) => BigInt(p?.price ?? 0)).catch(() => 0n);
  const xlm = stepToward(now, market);
  if (market == null) log("test price feed: no market price, holding");
  // shortcut: a refresh landing mid-drill resets Storm's fake price; drills take ~2 min, refreshes are an hour apart
  const sets: [string, string, bigint][] = [
    [A.oracle, A.tokens.XLM, xlm > 0n ? xlm : DRILL_XLM],
    [A.oracle, A.tokens.HUSDC, 10_000_000n],
    ...(A.drill?.oracle ? ([[A.drill.oracle, A.tokens.XLM, DRILL_XLM], [A.drill.oracle, A.tokens.HUSDC, 10_000_000n]] as [string, string, bigint][]) : []),
  ];
  for (const [oracle, asset, price] of sets) {
    const r = await send(oracle, "set_price", [h.assetVal({ stellar: asset }), h.i128(price)], oracleAdmin).catch((e) => {
      roundUnexpectedErrors++;
      log("test price feed:", e?.message ?? e);
      return null;
    });
    if (r) log(`test price feed refreshed${oracle === A.oracle && asset === A.tokens.XLM ? `: XLM $${(Number(price) / 1e7).toFixed(4)}${market ? ` (market $${(Number(market) / 1e7).toFixed(4)})` : ""}` : ""}`);
    else ok = false;
  }
  nextOracleAt = Date.now() + (ok ? ORACLE_EVERY_MS : RETRY_MS);
}

view.me = me;
if (TTY) {
  let frame = 0;
  process.stdout.write("\x1b[?25l"); // hide the cursor while drawing
  process.on("exit", () => process.stdout.write("\x1b[?25h\n"));
  process.on("SIGINT", () => process.exit(0));
  setInterval(() => process.stdout.write("\x1b[H\x1b[2J" + screen(view, frame++)), 200);
} else console.log(screen(view, 0, false).split("\n").slice(0, 6).map((l, i) => (i ? l.slice(0, 16) : l)).join("\n")); // the art and name; state isn't known yet
const HORIZON = isMainnet ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org";
const watched = () => [...A.pools, ...(A.drill ? [A.drill.pool] : [])];
let nextWatchersAt = 0;
/** Refresh the screen's pool table, and every 5 minutes, who else is watching. */
/** Smart wallets with a Hatch shield on a Blend pool: when the pool shows a warning sign,
 *  arm the guard, then withdraw what the pool can pay back to the wallet. */
const SCALAR_12 = 1_000_000_000_000n;
async function shieldRound() {
  if (!A.shield) return;
  const n = Number(await read(A.shield, "count", []).catch(() => 0));
  const guards: [string, number][] = n ? await read(A.shield, "guards", [h.u32(0), h.u32(n)]).catch(() => []) : [];
  if (guards.length !== view.shields) log(`shield: ${guards.length} smart wallet${guards.length === 1 ? "" : "s"} guarded`);
  view.shields = guards.length;
  for (const [wallet, rule] of guards) {
    const who = `wallet ${wallet.slice(0, 6)}`;
    const g = await read(A.shield, "guard", [h.addr(wallet), h.u32(rule)]).catch(() => null);
    if (!g) continue; // removed by its owner
    const { pool, asset } = g.params;
    const [res, pos] = await Promise.all([read(pool, "get_reserve", [h.addr(asset)]).catch(() => null), read(pool, "get_positions", [h.addr(wallet)]).catch(() => null)]);
    if (!res || !pos) {
      log(`${who}: couldn't read its pool position`);
      continue;
    }
    const idx = String(res.config.index);
    const d = res.data;
    const bRate = BigInt(d.b_rate);
    let cash = ((BigInt(d.b_supply) * bRate) / SCALAR_12 - (BigInt(d.d_supply) * BigInt(d.d_rate)) / SCALAR_12) * 9_999n / 10_000n;
    const reqs: xdr.ScVal[] = [];
    for (const [type, map] of [[1, pos.supply], [3, pos.collateral]] as const) {
      const have = (BigInt(map?.[idx] ?? 0) * bRate) / SCALAR_12;
      const amt = have < cash ? have : cash;
      if (amt > 0n) {
        reqs.push(h.struct({ address: h.addr(asset), amount: h.i128(amt), request_type: h.u32(type) }));
        cash -= amt;
      }
    }
    if (!reqs.length) continue; // nothing in the pool, or no cash to take yet
    const warning = await read(A.shield, "warning", [h.addr(wallet), h.u32(rule)]).catch(() => null);
    if (warning === null || warning === undefined) continue;
    if (!(await trySend(`${who} arm shield (sign ${warning})`, A.shield, "arm", [h.addr(wallet), h.u32(rule)]))) continue;
    try {
      const r = await withRpc(async (net) => {
        const tx = await h.prepareShieldExit(net, me, pool, wallet, Number(rule), reqs);
        tx.sign(bot!);
        return h.send(net, tx);
      });
      log(`${who} shield exit from ${A.pool_names?.[pool] ?? pool.slice(0, 6)}: ${EXPLORER}/tx/${r.hash}`);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (!isExpectedRevert(msg)) roundUnexpectedErrors++;
      log(`${who} shield exit: not now (${msg.match(/Error\([^)]*\)/)?.[0] ?? msg.slice(0, 80)})`);
    }
  }
}
async function refreshView(ledger: number) {
  ledger = await withRpc(async (n) => (await h.server(n).getLatestLedger()).sequence).catch(() => ledger);
  view.pools = await Promise.all(
    watched().map(async (p) => {
      const [cfg, last] = await Promise.all([read(p, "get_config", []).catch(() => null), read(A.memory, "latest", [h.addr(p)]).catch(() => null)]);
      return { name: A.pool_names?.[p] ?? p.slice(0, 6), status: cfg ? Number(cfg.status) : null, recordedAgo: last?.ledger ? Math.max(0, ledger - Number(last.ledger)) * 5 : null };
    }),
  );
  if (Date.now() < nextWatchersAt) return;
  nextWatchersAt = Date.now() + 5 * 60_000;
  const seen = await withRpc((n) => h.pokeLedgers(n, me, A.memory, watched()))
    .then((ls) => h.watchersAt(HORIZON, A.memory, ls))
    .catch(() => null);
  if (seen) view.watchers = new Set([...seen.keys(), me]).size;
}
log(`autopilot watcher (${isMainnet ? "mainnet" : "testnet"}) ${me}`);
log(`rpc: ${rpcs.join(", ")}`);
log(`tier 0 (public rules): on · tier 1 (proven model): ${tier1 ? "on" : "off (no model files)"} · tier 2 (LLM review, ${REVIEW_MODEL}): ${reviewer ? "on" : "off (not signed in, or no reviewer key)"}`);
let round = 0;
for (;; round++) {
  roundUnexpectedErrors = 0;
  let rpcOk = false;
  try {
    const ledger = await withRpc(async (n) => (await h.server(n).getLatestLedger()).sequence);
    rpcOk = true;
    await oracleUpkeep();
    const alarmCache = new Map<string, boolean>();
    const checkAlarm = async (pool: string, asset: string) => {
      const k = `${pool}:${asset}`;
      if (!alarmCache.has(k)) {
        const hit = await liveAlarm(pool, asset);
        alarmCache.set(k, hit);
        if (hit) log(`model alarm on ${A.pool_names?.[pool] ?? pool} (${asset.slice(0, 6)})`);
      }
      return alarmCache.get(k)!;
    };
    for (const pool of watched()) {
      await checkAlarm(pool, A.tokens.XLM);
      await poke(pool, ledger);
    }
    const proofs = new Map<string, xdr.ScVal | null>();
    // read every vault (10 at a time), then act: exits before moves
    const ids = rotate(await vaults(), me);
    const plans: { id: string; v: VaultView; asset: string; act: Action }[] = [];
    for (let k = 0; k < ids.length; k += 10) {
      await Promise.all(
        ids.slice(k, k + 10).map(async (id) => {
          const info = await read(id, "info", []).catch(() => null);
          if (!info) return;
          const v: VaultView = {
            id,
            phase: phaseOf(info.phase),
            pool: info.pool ?? null,
            aiExit: info.rules.ai_exit,
            pools: info.rules.pools,
            lastMove: Number(info.last_move),
            cooldown: Number(info.rules.cooldown),
          };
          if (v.phase === "Idle") return; // empty vault: nothing to protect
          const active = v.phase === "Active" && v.pool;
          const warning = active ? await read(id, "warning", []).catch(() => null) : null;
          const modelHit = active && v.aiExit ? await checkAlarm(v.pool!, info.asset) : false;
          const quotes: Record<string, number> = {};
          if (active && round % MOVE_CHECK_EVERY === 0)
            for (const to of v.pools)
              if (to !== v.pool) {
                const q = await read(id, "quote", [h.addr(to)]).catch(() => null);
                if (q !== null && q !== undefined) quotes[to] = Number(q);
              }
          const act = decide(v, { ledger, warning: warning ?? null, modelAlarm: modelHit, quotes }, Number(info.rules.min_gain_bps));
          plans.push({ id, v, asset: info.asset, act });
        }),
      );
    }
    view.vaults = ids.length;
    view.withMoney = plans.length;
    plans.sort((a, b) => urgency(a.act) - urgency(b.act));
    for (const { id, v, asset, act } of plans) {
      const who = `vault ${id.slice(0, 6)}`;
      if (act.kind === "exit") await trySend(`${who} exit (${act.reason})`, id, "exit", [h.addr(me), xdr.ScVal.scvVoid()]);
      else if (act.kind === "prove-and-exit") {
        const pk = `${v.pool!}:${asset}`;
        if (!proofs.has(pk)) proofs.set(pk, await proveAlarm(v.pool!, asset, ledger));
        const p = proofs.get(pk);
        if (p) await trySend(`${who} exit (model alarm, proven)`, id, "exit", [h.addr(me), p]);
      } else if (act.kind === "rebalance") await trySend(`${who} move to ${A.pool_names?.[act.to] ?? act.to} (+${act.gainBps} bps/yr)`, id, "rebalance", [h.addr(me), h.addr(act.to)]);
    }
    await shieldRound();
    if (round % 12 === 0) await reviewPools();
    if (round % 6 === 0) await refreshView(ledger).catch(() => {});
  } catch (e: any) {
    roundUnexpectedErrors++;
    log("round failed:", e?.message ?? e);
  }
  consecutiveFailedRounds = rpcOk && roundUnexpectedErrors === 0 ? 0 : consecutiveFailedRounds + 1;
  view.round = round;
  view.live = rpcOk;
  try {
    writeFileSync(STATUS_FILE, JSON.stringify({ ...view, at: Date.now() }));
  } catch {
    /* the screen is optional */
  }
  if (process.env.HATCH_HEARTBEAT && isHealthyRound(rpcOk, roundUnexpectedErrors, consecutiveFailedRounds)) {
    writeFileSync(process.env.HATCH_HEARTBEAT, String(Date.now()));
  } else if (!isHealthyRound(rpcOk, roundUnexpectedErrors, consecutiveFailedRounds)) {
    log(`unhealthy round (${consecutiveFailedRounds} consecutive failed)`);
    // Docker's restart policy only restarts a process that exits, not one that is merely unhealthy
    if (consecutiveFailedRounds >= 24) {
      log("too many failed rounds in a row: exiting so the supervisor restarts the watcher");
      process.exit(1);
    }
  }
  await new Promise((ok) => setTimeout(ok, 5_000));
}
