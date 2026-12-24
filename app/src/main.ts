import "./polyfill.ts";
import "./style.css";
import { StellarWalletsKit, Networks } from "@creit.tech/stellar-wallets-kit";
import { defaultModules } from "@creit.tech/stellar-wallets-kit/modules/utils";
import { Asset, Keypair, Operation, TransactionBuilder, xdr, scValToNative } from "@stellar/stellar-sdk";
import depTestnet from "../../deployments.testnet.json";
import depMainnet from "../../deployments.mainnet.json";
import trace from "../../backtest/yieldblox-trace.json";
import autopilotReplay from "../../backtest/yieldblox-autopilot.json";
import modelReport from "../../backtest/model-report.json";
import drillLog from "../../drills.testnet.json"; // written by scripts/drill.ts
import * as h from "../../sdk/hatch.ts";
import { screen, type WatchState } from "../../bot/screen.ts";

// ---------- setup ----------

const NET_KEY = "hatch-network";
const selectedNet: "testnet" | "mainnet" =
  typeof localStorage !== "undefined" && localStorage.getItem(NET_KEY) === "mainnet" ? "mainnet" : "testnet";
const isMainnet = selectedNet === "mainnet";
const NET_LABEL = isMainnet ? "Mainnet" : "Testnet";
const NET_LOWER = isMainnet ? "mainnet" : "testnet";
const dep: any = isMainnet ? depMainnet : depTestnet;
const A: any = dep.autopilot ?? {};
const isDeployed = Boolean(A.factory && (A.pools?.length ?? 0) > 0);
// vaults made by older factories keep their code; the newest factory makes new ones
const FACTORIES: string[] = A.factory ? [A.factory, ...(A.old_factories ?? [])] : [];
const MAINNET_RPC: string = import.meta.env.VITE_MAINNET_RPC ?? h.MAINNET.rpcUrl;
const net: h.Net = isMainnet
  ? { rpcUrl: MAINNET_RPC, passphrase: h.MAINNET.passphrase, hatch: dep.hatch_evac ?? "" }
  : { ...h.TESTNET, hatch: dep.hatch_evac };
const XLM: string = dep.xlm;
// The coin a vault holds: XLM, or test USDC on testnet (Harbor and Meadow lend it). One vault per coin.
const COIN_KEY = "hatch-coin";
const USDC: string | undefined = isMainnet ? undefined : A.tokens?.HUSDC;
const COIN: "XLM" | "USDC" = USDC && localStorage.getItem(COIN_KEY) === "USDC" ? "USDC" : "XLM";
const ASSET: string = COIN === "USDC" ? USDC! : XLM;
/** USDC vaults also leave when the pool's USDC price is this far from $1 (bps). */
const PEG_BPS = 200;
const coinSwitch = () =>
  USDC
    ? `<span class="coin" role="group" aria-label="Which coin">${(["XLM", "USDC"] as const)
        .map((c) => `<button type="button" class="ghost small${c === COIN ? " on" : ""}" data-coin="${c}" aria-pressed="${c === COIN}">${c}</button>`)
        .join("")}</span>`
    : "";
const READER: string = A.reader || ""; // any funded account: public reads are simulations
const EXPLORER = isMainnet ? "https://stellar.expert/explorer/public" : "https://stellar.expert/explorer/testnet";
const MAINNET = "https://stellar.expert/explorer/public";
const FAUCET = "https://lab.stellar.org/account/fund?$=network$id=testnet";
function switchNetwork(target: "testnet" | "mainnet") {
  localStorage.setItem(NET_KEY, target);
  location.reload(); // stay on the same page
}
// shortcut: set VITE_REPO_URL at build time; repo links stay hidden while it's empty
const REPO_URL: string = (import.meta.env.VITE_REPO_URL ?? "").replace(/\/$/, "");
const { LEDGERS_PER_YEAR, LEDGERS_PER_HOUR } = h;
const POOL_NAMES: Record<string, string> = A.pool_names ?? {};
// Blend's own testnet pool lends Blend's test USDC, not Hatch's: USDC vaults use Harbor and Meadow
const POOLS: string[] = COIN === "USDC" ? [A.pool_harbor, A.pool_meadow] : (A.pools ?? []);
const POOL_ABOUT: Record<string, string> = isMainnet
  ? {}
  : {
      [A.pool_harbor]: "A Blend pool Hatch runs on testnet, with a low base rate.",
      [A.pool_meadow]: "A Blend pool Hatch runs on testnet. Busier, so it pays more.",
      [dep.blend_pool]: "Blend's own public testnet pool.",
    };
const REASONS = h.EXIT_REASONS;
const VERDICTS = ["Fine", "Watch", "Stop moves in", "Warn users"];
const VERDICT_PILL = ["green", "indigo", "amber", "red"];

let me = "";
let vaultId: string | null = null;
const $ = (sel: string) => document.querySelector(sel) as HTMLElement;
const main = () => $("#main");
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const num = (n: number, dp = 2) => n.toLocaleString("en-US", { maximumFractionDigits: dp });
const signed = (n: number, dp = 1) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${num(Math.abs(n), dp)}`;
const commas = (s: string) => s.replace(/\d{4,}(\.\d+)?/g, (m) => num(Number(m), 2));
const xlm = (stroops: bigint | number, coin: string = COIN) => `${num(Number(stroops) / 1e7, 2)} ${coin}`;
const pct = (bps: number, dp = 2) => `${num(bps / 100, dp)}%`;
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const contractLink = (id: string, label?: string) => `<a href="${EXPLORER}/contract/${id}" target="_blank" rel="noreferrer" class="mono" title="${id}">${esc(label ?? short(id))}</a>`;
const accountLink = (id: string) => `<a href="${EXPLORER}/account/${id}" target="_blank" rel="noreferrer" class="mono" title="${id}">${short(id)}</a>`;
const txLink = (hash: string, label = "transaction") => `<a href="${EXPLORER}/tx/${hash}" target="_blank" rel="noreferrer">${esc(label)} ↗</a>`;
const blockLink = (l: number, mainnet = false) => `<a href="${mainnet ? MAINNET : EXPLORER}/ledger/${l}" target="_blank" rel="noreferrer">block ${l.toLocaleString("en-US")}</a>`;
const poolName = (p: string) => POOL_NAMES[p] ?? short(p);
const tip = (text: string) => `<span class="q" tabindex="0" role="note" aria-label="${esc(text)}" data-tip="${esc(text)}">i</span>`;
const repoLink = (label = "Code on GitHub ↗") => (REPO_URL ? `<a href="${REPO_URL}" target="_blank" rel="noreferrer">${label}</a>` : "");
const copyBox = (cmd: string) => `<div class="copy"><code>${esc(cmd)}</code><button data-copy="${esc(cmd)}">Copy</button></div>`;
const read = (c: string, m: string, args: xdr.ScVal[] = []) => h.read(net, READER, c, m, args);
const safe = async <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);
async function findVault(who: string): Promise<string | null> {
  for (const f of FACTORIES) {
    const v = await read(f, "vault_of", [h.addr(who), h.addr(ASSET)]); // a failed read must not look like "no vault"
    if (v) return v;
  }
  return null;
}
let vaultKnown = false; // false: the lookup failed or hasn't run
async function lookUpVault() {
  vaultKnown = false;
  vaultId = isDeployed ? await findVault(me) : null;
  vaultKnown = true;
}
const query = (k: string) => new URLSearchParams(location.hash.split("?")[1] ?? "").get(k);
const go = (hash: string) => (location.hash === hash ? route() : void (location.hash = hash));

function toast(msg: string, ms = 7000) {
  const t = $("#toast");
  t.innerHTML = msg;
  t.classList.add("show");
  clearTimeout((t as any)._t);
  (t as any)._t = setTimeout(() => t.classList.remove("show"), ms);
}

function plainError(e: any): string {
  const m = String(e?.message ?? e);
  if (/rejected|declined|denied|cancel/i.test(m)) return "You cancelled in your wallet. Nothing changed.";
  const code = Number(m.match(/Error\(Contract, #(\d+)\)/)?.[1]);
  const words: Record<number, string> = {
    1: "Those settings or that amount aren't allowed.",
    2: "There is nothing in your vault to take out.",
    3: "That pool isn't on your list.",
    13: "Your vault is finishing an exit. Try again in a minute.",
    14: "That move is too small to pay for its watcher fee, so your vault refused it."
  };
  if (words[code]) return words[code];
  if (/insufficient|balance/i.test(m)) return "Your wallet doesn't hold enough XLM for that (keep a few XLM for fees).";
  if (/not found|404/i.test(m)) return `Your wallet account isn't funded on ${NET_LOWER} yet.${isMainnet ? "" : " Fund it with test XLM first."}`;
  if (/^Pick |^Enter /.test(m)) return esc(m);
  return "Something went wrong: " + esc(m).slice(0, 200);
}

async function busy<T>(btn: HTMLButtonElement | null, label: string, f: () => Promise<T>): Promise<T | undefined> {
  const old = btn?.innerHTML;
  if (btn) (btn.disabled = true), (btn.textContent = label);
  try {
    return await f();
  } catch (e: any) {
    console.warn(e);
    toast(plainError(e), 9000);
  } finally {
    if (btn) (btn.disabled = false), (btn.innerHTML = old ?? "");
  }
}

// ---------- wallet ----------

StellarWalletsKit.init({ modules: defaultModules(), network: isMainnet ? Networks.PUBLIC : Networks.TESTNET });
let wallet = {
  signTransaction: (x: string) => StellarWalletsKit.signTransaction(x, { networkPassphrase: net.passphrase, address: me }),
};

function walletHelp() {
  openModal(`
    <h3 id="modal-title">Connect a Stellar wallet</h3>
    <ol class="steps3">
      <li><b>Install a wallet.</b> <span class="muted">Varial (formerly Freighter), xBull, Lobstr, Albedo or Hana. The next screen lists them with install links.</span></li>
      <li><b>Switch it to ${NET_LABEL}</b> <span class="muted">in the wallet's network settings.</span></li>
      ${isMainnet ? `<li><b>Real XLM notice:</b> <span class="muted">Mainnet transactions use real funds. Keep a few XLM for network fees.</span></li>` : `<li><b>Get free test XLM</b> <span class="muted">from</span> <a href="${FAUCET}" target="_blank" rel="noreferrer">Stellar Lab's faucet ↗</a></li>`}
    </ol>
    <p class="muted small">Connecting only shares your public address. Nothing is signed until you approve a transaction.</p>
    <div class="row"><button id="pick-wallet">Choose wallet</button><button class="ghost" data-close>Not now</button></div>`);
  $("#pick-wallet").onclick = () => {
    closeModal();
    connect();
  };
}

async function connect() {
  try {
    const { address } = await StellarWalletsKit.authModal();
    if (address) await onConnected(address);
  } catch {
    /* dismissed: nothing to do */
  }
}

async function onConnected(address: string) {
  me = address;
  await lookUpVault().catch(() => {}); // the dashboard asks again
  go("#/dashboard");
}

function disconnect() {
  StellarWalletsKit.disconnect().catch(() => {});
  me = "";
  vaultId = null;
  go("#/home");
}

const walletBalance = () => cached(`bal:${me}:${COIN}`, 20_000, () => safe(read(ASSET, "balance", [h.addr(me)])));
const forgetWallet = () => {
  delete cache[`bal:${me}:${COIN}`];
  delete cache[`events:${vaultId}`];
  delete cache[`rawevents:${vaultId}`];
  delete cache.ledger;
};

function renderNav(r: string) {
  const links: [string, string][] = me
    ? [["dashboard", "Dashboard"], ["home", "About"], ["watchers", "Watchers"]]
    : [["home", "About"], ["setup", "Try setup"], ["watchers", "Watchers"]];
  const on = r === "setup" && me ? "dashboard" : r;
  $("#nav").innerHTML = `
    ${links.map(([k, l]) => `<a href="#/${k}" data-route="${k}" class="${k === on ? "on" : ""}" ${k === on ? 'aria-current="page"' : ""}>${l}</a>`).join("")}
    <span class="pop-wrap"><button type="button" class="net ${isMainnet ? "mainnet" : ""}" data-pop aria-expanded="false" aria-controls="net-pop">${NET_LABEL}${isMainnet && !isDeployed ? " (pending)" : ""} <span class="i" aria-hidden="true">i</span></button>
      <span class="pop right" id="net-pop" hidden>
        <span>${
          isMainnet
            ? isDeployed
              ? "Hatch is connected to Stellar Mainnet. Real XLM is used for deposits and fees."
              : "Hatch isn't on Stellar Mainnet yet. Switch to Testnet to try it with test XLM."
            : "Hatch is on Stellar's test network. Test money only: nothing here is worth real money."
        }</span>
        <button type="button" class="ghost small" id="net-switch">Switch to ${isMainnet ? "Testnet" : "Mainnet"}</button>
      </span></span>
    ${
      me
        ? `<span class="pop-wrap"><button type="button" class="chip" data-pop aria-expanded="false" aria-controls="me-pop" title="${me}"><span class="dot" aria-hidden="true"></span>${short(me)} ▾</button>
            <span class="pop right" id="me-pop" hidden><span class="micro">Connected wallet</span><code class="small">${me}</code><span class="row"><button type="button" class="ghost small" data-copy="${me}">Copy address</button><a class="small" href="${EXPLORER}/account/${me}" target="_blank" rel="noreferrer">See on the explorer ↗</a></span><span class="small" id="bal">&nbsp;</span>
              <span class="row"><button type="button" class="ghost small" id="switch">Switch wallet</button><button type="button" class="ghost small" id="disconnect">Disconnect</button></span></span></span>`
        : `<button type="button" class="connect">Connect wallet</button>`
    }`;
  $("#net-switch").onclick = () => switchNetwork(isMainnet ? "testnet" : "mainnet");
  if (!me) return;
  $("#switch").onclick = connect;
  $("#disconnect").onclick = disconnect;
  walletBalance().then((b) => {
    const el = document.getElementById("bal");
    if (el && b !== null) el.textContent = `${xlm(BigInt(b))} in your wallet`;
  });
}

// dev builds only: a test key can stand in for a wallet (not in production builds)
if (import.meta.env.DEV) {
  (window as any).__hatchDevConnect = (secret: string) => {
    const kp = Keypair.fromSecret(secret);
    wallet = {
      signTransaction: async (x: string) => {
        const tx = TransactionBuilder.fromXDR(x, net.passphrase);
        tx.sign(kp);
        return { signedTxXdr: tx.toXDR() } as any;
      },
    };
    return onConnected(kp.publicKey());
  };
}

async function submit(contractId: string, method: string, args: xdr.ScVal[]) {
  const { tx } = await h.prepare(net, me, contractId, method, args);
  const { signedTxXdr } = await wallet.signTransaction(tx.toXDR());
  return h.send(net, TransactionBuilder.fromXDR(signedTxXdr, net.passphrase));
}

// ---------- modal, popovers ----------

let lastFocus: HTMLElement | null = null;
function openModal(html: string) {
  lastFocus = document.activeElement as HTMLElement;
  const m = $("#modal");
  m.innerHTML = `<div class="card stack">${html}</div>`;
  m.hidden = false;
  (m.querySelector("button, a") as HTMLElement | null)?.focus();
}
function closeModal() {
  $("#modal").hidden = true;
  lastFocus?.focus();
}
function closePops(except?: Element | null) {
  document.querySelectorAll<HTMLElement>(".pop:not([hidden])").forEach((p) => {
    if (except && p.parentElement!.contains(except)) return;
    p.hidden = true;
    p.parentElement!.querySelector("[data-pop]")?.setAttribute("aria-expanded", "false");
  });
}
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("#modal").hidden) closeModal();
  const f = document.activeElement as HTMLElement | null;
  if (f?.matches?.(".q")) f.blur(); // tooltips open on focus
  closePops();
});
$("#modal").addEventListener("click", (e) => {
  if (e.target === $("#modal") || (e.target as HTMLElement).closest("[data-close]")) closeModal();
});

// ---------- public data ----------

type PoolView = {
  id: string;
  status: number | null;
  supplied: number;
  borrowed: number;
  util: number;
  earnedBps: number | null;
  earnedHours: number;
  review: any;
  priceMoveBps: number | null;
  valueDrop: boolean;
  blendCode: boolean;
};

const cache: Record<string, { at: number; v: any }> = {};
async function cached<T>(key: string, ms: number, f: () => Promise<T>): Promise<T> {
  const c = cache[key];
  if (c && Date.now() - c.at < ms) return c.v;
  const v = await f();
  cache[key] = { at: Date.now(), v };
  return v;
}

const earned = (pool: string) => h.earnedRate(net, READER, A.memory, pool, ASSET);

function poolData(id: string): Promise<PoolView> {
  return cached(`pool:${id}`, 30_000, async () => {
    const [live, cfg, review, f, e, code] = await Promise.all([
      safe(read(A.memory, "live", [h.addr(id)])),
      safe(read(id, "get_config")),
      safe(read(A.review, "latest", [h.addr(id)])),
      safe(read(A.memory, "live_features", [h.addr(id), h.addr(ASSET)])),
      earned(id),
      safe(h.wasmHash(net, id)),
    ]);
    let supplied = 0;
    let borrowed = 0;
    const i = live?.assets?.indexOf(ASSET) ?? -1;
    if (i >= 0) {
      const r = live.reserves[i];
      supplied = Number((BigInt(r.b_supply) * BigInt(r.b_rate)) / 10n ** 12n) / 1e7;
      borrowed = Number((BigInt(r.d_supply) * BigInt(r.d_rate)) / 10n ** 12n) / 1e7;
    }
    return {
      id,
      status: cfg ? Number(cfg.status) : null,
      supplied,
      borrowed,
      util: supplied > 0 ? (borrowed / supplied) * 10_000 : 0,
      earnedBps: e.bps,
      earnedHours: e.hours,
      review,
      priceMoveBps: f ? Number(f[1]) : null,
      valueDrop: f ? Number(f[7]) < 0 : false,
      blendCode: code ? (A.wasm?.pool ? code === A.wasm.pool : code.startsWith("a41fc53d")) : false,
    };
  });
}
const allPools = () => Promise.all(POOLS.map(poolData));

type PoolPoke = { pool: string; ledger: number | null; delta: number | null };
type WatcherStatus = {
  nowLedger: number;
  state: "live" | "quiet" | "stale";
  newest: PoolPoke | null;
  pokes: PoolPoke[];
  vaultCount: number;
  vaultIds: string[];
  modelHash: string | null;
  /** proposed, but still waiting out the public delay */
  pendingModel: { hash: string; liveAt: number } | null;
  reviewedCount: number;
};

const agoWords = (ledgers: number | null) => {
  if (ledgers === null) return "never";
  const sec = Math.max(0, Math.round(ledgers * 5));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hrs = Math.round(min / 60);
  return hrs < 48 ? `${hrs}h ago` : `${num(hrs / 24, 1)}d ago`;
};

const allVaultIds = () =>
  cached("vaults:all", 30_000, async () => {
    const out: string[] = [];
    for (const f of FACTORIES)
      for (let start = 0; ; start += 50) {
        const page: string[] = (await safe(read(f, "vaults", [h.u32(start), h.u32(50)]))) ?? [];
        out.push(...page);
        if (page.length < 50) break;
      }
    return out;
  });

const watcherStatus = (): Promise<WatcherStatus> =>
  cached("watcher:status", 20_000, async () => {
    const [latest, vaultIds, zkCur, pending, snaps, revs] = await Promise.all([
      safe(nowLedger()),
      allVaultIds(),
      safe(read(A.zk, "current", [])),
      safe(read(A.zk, "pending", [])),
      Promise.all(POOLS.map((id) => safe(read(A.memory, "latest", [h.addr(id)])))),
      Promise.all(POOLS.map((id) => safe(read(A.review, "latest", [h.addr(id)])))),
    ]);
    const now = latest ?? 0;
    const pokes: PoolPoke[] = POOLS.map((pool, i) => {
      const l = snaps[i]?.ledger != null ? Number(snaps[i].ledger) : null;
      return { pool, ledger: l, delta: l != null && now ? Math.max(0, now - l) : null };
    });
    const newest = pokes.filter((p) => p.delta !== null).sort((a, b) => a.delta! - b.delta!)[0] ?? null;
    const state: WatcherStatus["state"] =
      !newest || newest.delta! > 180 ? "stale" : newest.delta! > 30 ? "quiet" : "live";
    const modelHash = zkCur ? Buffer.from(zkCur).toString("hex") : null;
    return {
      nowLedger: now,
      state,
      newest,
      pokes,
      vaultCount: vaultIds.length,
      vaultIds,
      modelHash,
      pendingModel: pending ? { hash: Buffer.from(pending.hash).toString("hex"), liveAt: Number(pending.live_at) } : null,
      reviewedCount: revs.filter(Boolean).length,
    };
  });

const watcherStateLabel = (s: WatcherStatus["state"]) =>
  s === "live" ? "Watcher live" : s === "quiet" ? "Watcher quiet" : "Watcher stale";
const watcherStatePill = (s: WatcherStatus["state"]) =>
  s === "live" ? "green" : s === "quiet" ? "amber" : "red";

/** Moves and exits watchers made, in the coin of each vault. Reason 7 is the owner taking money out. */
const recentWatcherWork = (vaultIds: string[]) =>
  cached(`watcher:work:${vaultIds.length}`, 30_000, async () => {
    const latest = await nowLedger();
    const topics = [[h.sym("hatch").toXDR("base64"), "**"]];
    const evs = await h.eventsSince(net, Math.max(A.deployed_ledger ?? 1, latest - 110_000), [{ type: "contract", topics }]);
    const work = evs
      .map((e) => ({ vault: String(e.contractId), kind: String(scValToNative(e.topic[1])), ledger: e.ledger, tx: e.txHash, d: scValToNative(e.value) }))
      .filter((e) => vaultIds.includes(e.vault))
      .filter((e) => e.kind === "moved" || (e.kind === "exited" && Number(e.d.reason) !== 7))
      .sort((a, b) => b.ledger - a.ledger)
      .slice(0, 5);
    return Promise.all(work.map(async (e) => ({ ...e, coin: (await cached(`asset:${e.vault}`, 3_600_000, () => read(e.vault, "info"))).asset === USDC ? "USDC" : "XLM" })));
  });

const reviewFlags = () =>
  cached("review:flags", 30_000, async () =>
    (await contractEvents(A.review))
      .filter((e) => e.topic[1] === "review" && Number(e.value?.verdict) >= 2)
      .map((e) => ({ pool: String(e.topic[2]), ledger: e.ledger, tx: e.tx, verdict: Number(e.value.verdict), note: String(e.value.note ?? "") })),
  ).catch(() => []);

// ---------- rate history charts ----------

type ChartMarker = { ledger: number; kind: "move" | "exit" | "flag"; text: string };
type ChartOverlay = {
  lastPokeLedger?: number | null;
  markers?: ChartMarker[];
  moveBarBps?: number | null; // user's current pool rate + min_gain_bps
  moveBarDiffBps?: number | null; // how much more this pool must earn to trigger a move
  headline?: { bps: number; hours: number } | null; // the pool's one headline rate (same as the tables)
};

/** Live relative age label that ticks every second without re-fetching. */
const agoSpan = (ledger: number | null, now: number, fetchedAt = Date.now()) => {
  if (ledger === null || !now) return "never";
  const baseSec = Math.max(0, Math.round((now - ledger) * 5));
  return `<span data-ago-base="${baseSec}" data-ago-at="${fetchedAt}">${agoWords(Math.max(0, now - ledger))}</span>`;
};
const formatSecAgo = (sec: number) => {
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hrs = Math.round(min / 60);
  return hrs < 48 ? `${hrs}h ago` : `${num(hrs / 24, 1)}d ago`;
};

/** Hourly rate one share really earned, from the memory contract's hourly records (kept ~5 days). */
const rateHistory = (pool: string) =>
  cached(`hist:${pool}`, 60_000, async () => {
    const hs: any[] = (await safe(read(A.memory, "history", [h.addr(pool)]))) ?? [];
    const pts = hs.map((s) => ({ l: Number(s.ledger), b: s.b_rates[s.assets.indexOf(ASSET)] })).filter((p) => p.b != null);
    const out: { l: number; bps: number }[] = [];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const z = pts[i];
      const start = Number(a.b);
      if (start > 0 && z.l > a.l) out.push({ l: z.l, bps: ((Number(z.b) - start) / start) * 10_000 * (LEDGERS_PER_YEAR / (z.l - a.l)) });
    }
    return out;
  });
const nowLedger = () => cached("ledger", 30_000, async () => (await h.server(net).getLatestLedger()).sequence);
const hoursAgo = (l: number, now: number) => {
  const r = Math.round((now - l) / LEDGERS_PER_HOUR); // round once, so no hour is skipped
  return r < 1 ? "under an hour ago" : r < 48 ? `${r} h ago` : `${num(r / 24, 1)} days ago`;
};

/** One pool's rate over time with real on-chain bot overlays (snapshots, moves, exits, review flags, move bar). */
function rateChart(pool: string, pts: { l: number; bps: number }[], now: number, ov: ChartOverlay = {}) {
  const name = esc(poolName(pool));
  const barNote =
    ov.moveBarBps != null
      ? `<div class="chart-note">Move bar: ${pct(ov.moveBarBps)} a year${ov.moveBarDiffBps != null ? ` (needs ${ov.moveBarDiffBps > 0 ? `+${pct(ov.moveBarDiffBps)}` : pct(ov.moveBarDiffBps)} a year more)` : ""}</div>`
      : "";
  const hl = ov.headline;
  const head = `<div><b>${name}</b>${hl ? `<div class="small muted">${pct(hl.bps)} a year · avg of last ${num(hl.hours, 0)} h</div>` : ""}</div>${barNote}`;
  if (pts.length < 2) return `<div class="chart">${head}<p class="small muted">Not enough history yet. A point is added every hour.</p></div>`;
  const W = 320, H = 158, L = 48, R = 12, T = 12, B = 28;
  const ys = pts.map((p) => p.bps / 100);
  const rawMin = Math.min(...ys), rawMax = Math.max(...ys);
  const span = Math.max(rawMax - rawMin, Math.abs(rawMax) * 0.1, 0.1);
  const barPct = ov.moveBarBps != null ? ov.moveBarBps / 100 : null;
  // Show the dashed move-bar line on-axis only if it doesn't flatten the rate curve
  const drawBar = barPct !== null && barPct >= rawMin - span * 2.5 && barPct <= rawMax + span * 2.5;
  const min = drawBar ? Math.min(rawMin, barPct!) : rawMin;
  const max = drawBar ? Math.max(rawMax, barPct!) : rawMax;
  const pad = Math.max((max - min) * 0.2, Math.abs(max) * 0.05, 0.05);
  const lo = Math.max(min >= 0 ? 0 : -Infinity, min - pad), hi = max + pad;
  const x0 = pts[0].l, x1 = Math.max(now, pts[pts.length - 1].l, ov.lastPokeLedger ?? 0);
  const X = (l: number) => L + ((l - x0) / (x1 - x0 || 1)) * (W - L - R);
  const Y = (v: number) => T + ((hi - v) / (hi - lo)) * (H - T - B);
  const dp = hi - lo < 1 ? 2 : hi - lo < 10 ? 1 : 0;
  const ticks = [lo, (lo + hi) / 2, hi];
  const path = pts.map((p, i) => `${i ? "L" : "M"}${X(p.l).toFixed(1)},${Y(p.bps / 100).toFixed(1)}`).join("");
  const data: [number, number, string][] = pts.map((p) => [+X(p.l).toFixed(1), +Y(p.bps / 100).toFixed(1), `${pct(p.bps)} a year · ${hoursAgo(p.l, now)}`]);
  const snapLedgers = [...pts.map((p) => p.l), ...(ov.lastPokeLedger && ov.lastPokeLedger >= x0 ? [ov.lastPokeLedger] : [])];
  if (ov.lastPokeLedger && ov.lastPokeLedger >= x0) {
    data.push([+X(ov.lastPokeLedger).toFixed(1), H - B, `Bot checked pool · block ${ov.lastPokeLedger.toLocaleString("en-US")}`]);
  }
  const markers = (ov.markers ?? []).filter((m) => m.ledger >= x0 && m.ledger <= x1);
  const markerSvg = markers
    .map((m) => {
      const mx = +X(m.ledger).toFixed(1);
      const my = m.kind === "exit" ? T + 8 : m.kind === "flag" ? T + 20 : T + 14;
      data.push([mx, my, m.text]);
      if (m.kind === "flag") {
        return `<line class="ev-line flag" x1="${mx}" x2="${mx}" y1="${T}" y2="${H - B}"/><polygon class="ev-dot flag" points="${mx},${my - 5} ${mx + 5},${my + 4} ${mx - 5},${my + 4}"/>`;
      }
      return `<line class="ev-line ${m.kind}" x1="${mx}" x2="${mx}" y1="${T}" y2="${H - B}"/><circle class="ev-dot ${m.kind}" cx="${mx}" cy="${my}" r="5"/>`;
    })
    .join("");
  const barSvg = drawBar
    ? `<line class="bar-line" x1="${L}" x2="${W - R}" y1="${Y(barPct!).toFixed(1)}" y2="${Y(barPct!).toFixed(1)}"/><text class="bar-label" x="${W - R}" y="${(Y(barPct!) - 4).toFixed(1)}" text-anchor="end">move bar ${num(barPct!, dp)}%</text>`
    : "";
  const label = `${name} rate over the last ${hoursAgo(x0, now).replace(" ago", "")}: from ${pct(pts[0].bps)} to ${pct(pts[pts.length - 1].bps)} a year${markers.length ? `, ${markers.length} bot event${markers.length === 1 ? "" : "s"}` : ""}`;
  return `<div class="chart">${head}
    <div class="plot">
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${label}" data-pts='${esc(JSON.stringify(data))}'>
        ${ticks.map((t) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${Y(t).toFixed(1)}" y2="${Y(t).toFixed(1)}"/><text class="tick" x="${L - 6}" y="${(Y(t) + 4).toFixed(1)}" text-anchor="end">${num(t, dp)}%</text>`).join("")}
        ${snapLedgers.map((l) => `<line class="snap-tick" x1="${X(l).toFixed(1)}" x2="${X(l).toFixed(1)}" y1="${H - B - 4}" y2="${H - B + 2}"/>`).join("")}
        <text class="tick" x="${L}" y="${H - 6}">${hoursAgo(x0, now)}</text><text class="tick" x="${W - R}" y="${H - 6}" text-anchor="end">now</text>
        ${barSvg}
        <path class="line" d="${path}"/>
        ${pts.map((p) => `<circle class="dot" cx="${X(p.l).toFixed(1)}" cy="${Y(p.bps / 100).toFixed(1)}" r="3.5"/>`).join("")}
        ${markerSvg}
        <line class="cross" y1="${T}" y2="${H - B}" x1="0" x2="0" style="visibility:hidden"/>
        <rect class="hit" x="${L}" y="0" width="${W - L - R}" height="${H}"/>
      </svg>
      <div class="ctip" hidden></div>
    </div>
    <div class="sr"><table><caption>${label}</caption><tr><th>When</th><th>Rate a year</th></tr>${pts.map((p) => `<tr><td>${hoursAgo(p.l, now)}</td><td>${pct(p.bps)}</td></tr>`).join("")}</table></div>
  </div>`;
}

function buildMarkers(pool: string, work: WatcherWork[], flags: { pool: string; ledger: number; verdict: number; note: string }[]): ChartMarker[] {
  const out: ChartMarker[] = [];
  for (const e of work) {
    if (e.kind === "moved" && (e.d.to === pool || e.d.from === pool)) {
      const dir = e.d.to === pool ? "Moved in" : "Moved out";
      out.push({ ledger: e.ledger, kind: "move", text: `${dir} (${xlm(e.d.amount, e.coin)}) · +${pct(Number(e.d.gain_bps))} a year · block ${e.ledger.toLocaleString("en-US")}` });
    } else if (e.kind === "exited" && e.d.pool === pool) {
      out.push({ ledger: e.ledger, kind: "exit", text: `Bot exit (${REASONS[e.d.reason] ?? "rule fired"}) · block ${e.ledger.toLocaleString("en-US")}` });
    }
  }
  for (const f of flags) {
    if (f.pool === pool) {
      out.push({ ledger: f.ledger, kind: "flag", text: `Review flag: ${VERDICTS[f.verdict] ?? "flagged"} · block ${f.ledger.toLocaleString("en-US")}` });
    }
  }
  return out;
}

const chartLegend = (hasMoveBar: boolean) =>
  `<div class="chart-legend" aria-label="Chart legend">
    <span class="lg"><span class="sw rate" aria-hidden="true"></span>Pool rate</span>
    <span class="lg"><span class="sw tick" aria-hidden="true"></span>Hourly record</span>
    <span class="lg"><span class="sw move" aria-hidden="true"></span>Bot move</span>
    <span class="lg"><span class="sw exit" aria-hidden="true"></span>Exit alarm</span>
    <span class="lg"><span class="sw flag" aria-hidden="true"></span>Review flag</span>
    ${hasMoveBar ? `<span class="lg"><span class="sw bar" aria-hidden="true"></span>Your move bar</span>` : ""}
  </div>`;

async function rateCharts(pools: string[], overlays: Record<string, ChartOverlay> = {}, showLegend = true) {
  const [hist, now, views] = await Promise.all([Promise.all(pools.map(rateHistory)), nowLedger().catch(() => 0), safe(allPools())]);
  for (const v of views ?? []) if (v.earnedBps != null) overlays[v.id] = { ...overlays[v.id], headline: { bps: v.earnedBps, hours: v.earnedHours } };
  const hasBar = Object.values(overlays).some((o) => o.moveBarBps != null);
  return `<div class="grid g3 charts">${pools.map((p, i) => rateChart(p, hist[i], now || hist[i][hist[i].length - 1]?.l || 0, overlays[p])).join("")}</div>${showLegend ? chartLegend(hasBar) : ""}`;
}

/** Crosshair and tooltip on every rate chart under root. */
function wireCharts(root: HTMLElement) {
  root.querySelectorAll<SVGSVGElement>(".chart svg[data-pts]").forEach((svg) => {
    const data: [number, number, string][] = JSON.parse(svg.dataset.pts!);
    const W = svg.viewBox.baseVal.width;
    const tipEl = svg.parentElement!.querySelector(".ctip") as HTMLElement;
    const cross = svg.querySelector(".cross") as SVGLineElement;
    svg.addEventListener("pointermove", (e) => {
      const r = svg.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width) * W;
      const [px, , text] = data.reduce((a, b) => (Math.abs(b[0] - x) < Math.abs(a[0] - x) ? b : a));
      cross.setAttribute("x1", String(px));
      cross.setAttribute("x2", String(px));
      cross.style.visibility = "visible";
      tipEl.textContent = text;
      tipEl.hidden = false;
    });
    svg.addEventListener("pointerleave", () => {
      tipEl.hidden = true;
      cross.style.visibility = "hidden";
    });
  });
}

const statusWords = (s: number | null): [string, string] =>
  s === null ? ["Unknown", "amber"] : s <= 1 ? ["Open", "green"] : s <= 3 ? ["On ice (no new loans)", "amber"] : s <= 5 ? ["Frozen", "red"] : ["Setting up", "amber"];

function warningSigns(p: PoolView) {
  const signs: string[] = [];
  if (!p.blendCode) signs.push("code isn't Blend's audited pool code");
  if (p.status !== null && p.status > 1) signs.push(statusWords(p.status)[0].toLowerCase());
  if (p.util > 9000) signs.push(`${pct(p.util, 0)} of its ${COIN} is lent out, so withdrawals may wait`);
  if (p.priceMoveBps !== null && p.priceMoveBps >= 2000) signs.push(`a price moved ${pct(p.priceMoveBps, 0)} since the last snapshot`);
  if (p.valueDrop) signs.push("share value went down");
  if (p.review && p.review.verdict >= 2) signs.push(`review says: ${VERDICTS[p.review.verdict].toLowerCase()}`);
  return signs;
}

function riskPill(p: PoolView) {
  const n = warningSigns(p).length;
  return n ? `<span class="pill ${n > 1 ? "red" : "amber"}">${n > 1 ? "Higher risk" : "Watch"}</span>` : `<span class="pill green">Lower risk</span>`;
}
function riskLabel(p: PoolView) {
  const signs = warningSigns(p);
  return `${riskPill(p)} <span class="small muted">${signs.length ? esc(signs.join("; ")) : "Blend's audited code, open, no warning signs now"}</span>`;
}

// testnet pools have thin liquidity, so a nearly fully lent pool shows an unrealistic rate
const skewed = (p: PoolView) => !isMainnet && (p.util > 9000 || (p.earnedBps ?? 0) > 5000);
const SKEW_NOTE = "Testnet pools have thin, uneven liquidity. When almost all of a pool's XLM is lent out, its rate shoots up. The math is right, but you wouldn't see this rate on mainnet.";
function earnedCell(p: PoolView) {
  if (p.earnedBps == null) return `<span class="muted">measuring</span>`;
  return `<b class="nowrap">${pct(p.earnedBps)} a year</b><div class="small muted nowrap">avg of last ${num(p.earnedHours, 0)} h</div>${skewed(p) ? `<div class="small amber-text">Skewed testnet rate ${tip(SKEW_NOTE)}</div>` : ""}`;
}
function reviewBadge(p: PoolView) {
  return p.review
    ? `<span class="pill ${VERDICT_PILL[p.review.verdict]}">${VERDICTS[p.review.verdict]}</span>`
    : `<span class="pill" title="The AI reviewer hasn't signed a verdict on this pool">No signed review</span>`;
}

function mainnetNotDeployedCard() {
  return `<div class="stack">
    <div class="row between"><span class="micro">Mainnet</span><span class="pill amber">Coming later</span></div>
    <p class="small">Hatch isn't on Stellar Mainnet yet, so there's nowhere to put real XLM. Everything works today on Testnet, with free test XLM.</p>
    <div class="row"><button type="button" data-switch-net="testnet">Switch to Testnet</button></div>
  </div>`;
}

// ---------- routing ----------

const routes: Record<string, () => Promise<unknown> | void> = { home, dashboard, setup, watchers };
const TITLES: Record<string, string> = { home: "Hatch Autopilot", dashboard: "Dashboard", setup: "Set up", watchers: "Watchers" };
// everything public lives on one page; these old page links now scroll to their section of it
const SECTIONS = ["how", "record", "pools", "trust", "reviews"];
let shown = "";
const toSection = (s: string) => {
  const el = document.getElementById(`sec-${s}`) as HTMLDetailsElement | null;
  if (!el || el.hidden) return;
  el.open = true;
  el.scrollIntoView();
};
function route() {
  const name = location.hash.replace(/^#\/?/, "").split(/[/?]/)[0] || "home";
  const sec = SECTIONS.includes(name) ? name : null;
  const r = sec ? "home" : routes[name] ? name : "home";
  renderNav(r);
  $("#nav").classList.remove("open");
  $(".menu-btn").setAttribute("aria-expanded", "false");
  document.title = r === "home" ? "Hatch Autopilot: your savings, always in the best safe pool" : `${TITLES[r]} · Hatch Autopilot`;
  if (sec && shown === "home" && document.getElementById(`sec-${sec}`)) return toSection(sec);
  shown = r;
  const done = Promise.resolve(routes[r]());
  if (sec) toSection(sec);
  else window.scrollTo(0, 0);
  const y = scrollY;
  done
    .then(() => sec && scrollY === y && toSection(sec)) // pools above it may have grown while loading
    .catch((e) => {
      console.warn(e);
      main().innerHTML = `<div class="card stack"><p>We couldn't read the chain just now. The ${NET_LOWER} RPC may be busy.</p><div class="row"><button id="retry">Try again</button></div></div>`;
      $("#retry").onclick = route;
    });
}
window.addEventListener("hashchange", route);
$(".menu-btn").onclick = () => {
  const open = $("#nav").classList.toggle("open");
  $(".menu-btn").setAttribute("aria-expanded", String(open));
};
document.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  closePops(t);
  const p = t.closest("[data-pop]") as HTMLElement | null;
  if (p) {
    const pop = p.parentElement!.querySelector(".pop") as HTMLElement;
    pop.hidden = !pop.hidden;
    p.setAttribute("aria-expanded", String(!pop.hidden));
  }
  const link = t.closest("a[href^=\"#/\"]");
  if (link && link.getAttribute("href") === location.hash) {
    e.preventDefault(); // same link again: no hashchange fires, so scroll there ourselves
    route();
  }
  if (t.closest(".connect")) walletHelp();
  const cs = t.closest("[data-coin]") as HTMLElement | null;
  if (cs && cs.dataset.coin !== COIN) {
    localStorage.setItem(COIN_KEY, cs.dataset.coin!);
    location.reload(); // every read and the vault lookup follow the coin
  }
  if (t.closest("#get-usdc")) busy(t.closest("#get-usdc") as HTMLButtonElement, "Check your wallet…", getUsdc);
  const sn = t.closest("[data-switch-net]") as HTMLElement | null;
  if (sn) switchNetwork(sn.dataset.switchNet as "testnet" | "mainnet");
  const mx = t.closest("[data-max]") as HTMLElement | null;
  if (mx) {
    const inp = document.querySelector<HTMLInputElement>(mx.dataset.max!);
    if (inp) (inp.value = mx.dataset.maxVal!), inp.dispatchEvent(new Event("input", { bubbles: true }));
  }
  const c = t.closest("[data-copy]") as HTMLElement | null;
  if (c) navigator.clipboard?.writeText(c.dataset.copy!).then(() => toast("Copied."), () => toast("Couldn't copy: select the text instead."));
});

// ---------- home ----------

function home() {
  const early = ybFirstBorrow - ybDana.exit_ledger;
  main().innerHTML = `
    <section class="hero hero-split">
      <div class="hero-copy">
        <div class="row" style="gap:8px"><span class="pill">On Stellar · Lending pools</span><span id="hero-watcher"></span></div>
        <h1 style="margin-top:18px">Your savings, always in <br />the best safe pool.</h1>
        <p class="sub">Put XLM${USDC ? " or USDC" : ""} in your own vault. Watchers keep it in the best-paying pool on your list, and pull it back to your wallet if a pool looks unsafe.</p>
        <ol class="steps-row" aria-label="How it works">
          <li><span class="num">1</span>Pick pools</li><li><span class="num">2</span>Set rules</li><li><span class="num">3</span>Watchers do the rest</li>
        </ol>
        <p class="small muted proof-line">In a replay of the real YieldBlox attack (Feb 2026), the public rules got savers out <b>${early} blocks before</b> the attacker's first borrow. <a href="#/record">See the replay</a></p>
        <div class="row">
          ${me ? `<a class="btn" href="#/dashboard">Open your dashboard</a>` : `<a class="btn" href="#/setup">Try the setup (no wallet needed)</a><button class="ghost connect">Connect wallet</button>`}
        </div>
      </div>
      <div class="hero-mascot" aria-hidden="true">
        <video id="hero-vid" src="/footer-background.mp4" autoplay muted loop playsinline preload="metadata"></video>
      </div>
    </section>
    ${isDeployed ? watcherBlock() : ""}
    <div class="folds flat">
      <details class="fold" id="sec-how"><summary>How it keeps you safe</summary><div class="fold-body">${howHtml()}</div></details>
      <details class="fold" id="sec-record"><summary>The attack replay</summary><div class="fold-body" id="rec-body"></div></details>
      <details class="fold" id="sec-pools"><summary>Pools, live</summary><div class="fold-body" id="pools-body"></div></details>
      <details class="fold" id="sec-trust"><summary>Trust &amp; security</summary><div class="fold-body">${trustHtml()}</div></details>
      <details class="fold" id="sec-reviews" hidden><summary>AI reviews</summary><div class="fold-body" id="rev-body"></div></details>
    </div>`;
  record($("#rec-body"));
  if (isDeployed) wireWatcherBlock();
  if (isDeployed)
    safe(watcherStatus()).then((ws) => {
      if (!ws) return;
      heroPill(ws);
      const el = document.getElementById("trust-model");
      if (el && ws.modelHash) el.innerHTML = ` The live model's fingerprint: ${contractLink(A.zk, ws.modelHash)}.${pendingWords(ws)}`;
    });
  const failed = (el: HTMLElement) => () => (el.innerHTML = `<p class="small">We couldn't read this from the chain just now. The ${NET_LOWER} RPC may be busy. <a href="#/home">Reload</a></p>`);
  // the AI reviewer isn't running yet: show its section only once a signed review exists
  const rev = allPools()
    .then(async (v) => {
      if (!v.some((p) => p.review)) return;
      $("#sec-reviews").hidden = false;
      await reviews($("#rev-body"));
    })
    .catch(() => {});
  return Promise.all([pools($("#pools-body")).catch(failed($("#pools-body"))), rev]);
}

// ---------- run a watcher (home) ----------

// the public site, so copied commands work wherever the page was opened (a local preview too)
const SITE_URL = "https://hatch-plum.vercel.app";
const IMAGE = "harshkkk/hatch-watcher:latest";
const HORIZON = isMainnet ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org";
const WATCHED: string[] = [...POOLS, ...(A.drill?.pool ? [A.drill.pool] : [])];
/** Accounts that recorded pools in the last ~6 hours: the watchers actually working. */
const watchersSeen = () =>
  cached("watchers:seen", 300_000, async () =>
    h.watchersAt(HORIZON, A.memory, await h.pokeLedgers(net, READER, A.memory, WATCHED)),
  );

function watcherCommands() {
  const key = isMainnet ? "stellar keys generate my-watcher" : "stellar keys generate my-watcher --network testnet --fund";
  return [
    `curl -O ${SITE_URL}/watcher/compose.yml`,
    key,
    'echo "HATCH_BOT_SECRET=$(stellar keys show my-watcher)" > .env',
    "docker compose up -d",
    "docker compose exec watcher node bot/view.ts",
  ];
}

function watcherBlock() {
  const cmds = watcherCommands();
  return `<section class="watch-block" id="run">
    <div class="watch-copy">
      <div class="micro">Run a watcher</div>
      <h2>Anyone can keep these vaults safe.</h2>
      <p class="muted">Watchers are small bots that check every vault every few seconds and send the exit or move when a rule is true. Each vault checks every request itself, so a watcher can't take anything, and more watchers only make exits faster. You earn 0.1 XLM per move.</p>
      <p id="watchers-count" class="watch-count" aria-live="polite"><span class="sk w40"></span></p>
      <div class="term-cmds" role="group" aria-label="Commands to run a watcher">
        ${cmds.map((c, i) => `<div class="term-line"><span class="term-prompt" aria-hidden="true">${i === 4 ? "#" : "$"}</span><code>${esc(c)}</code></div>`).join("")}
        <button type="button" class="small" data-copy="${esc(cmds.slice(0, 4).join("\n"))}">Copy commands</button>
      </div>
      <p class="small muted">Needs <a href="https://docs.docker.com/get-started/get-docker/" target="_blank" rel="noopener">Docker ↗</a> and the <a href="https://developers.stellar.org/docs/tools/cli/install-cli" target="_blank" rel="noopener">Stellar CLI ↗</a>. The last line opens the live screen shown here. The key only pays network fees. <a href="#/watchers">Open the Watchers tab</a>: build your own compose file, every step, and no-CLI options.</p>
    </div>
    <figure class="term-wrap">
      <pre class="term" id="term" aria-label="A watcher's live screen, drawn from the chain right now"></pre>
      <figcaption class="small muted">What a watcher's screen shows, drawn here from the chain right now.</figcaption>
    </figure>
  </section>`;
}

async function watcherView(): Promise<WatchState> {
  const [now, ids, work, seen] = await Promise.all([nowLedger(), allVaultIds(), safe(watcherStatus().then((ws) => recentWatcherWork(ws.vaultIds))), safe(watchersSeen())]);
  const pools = await Promise.all(
    WATCHED.map(async (p) => {
      const [cfg, last] = await Promise.all([safe(read(p, "get_config")), safe(read(A.memory, "latest", [h.addr(p)]))]);
      return { name: poolName(p), status: cfg ? Number(cfg.status) : null, recordedAgo: last?.ledger ? Math.max(0, now - Number(last.ledger)) * 5 : null };
    }),
  );
  const recent = (work ?? [])
    .slice(0, 4)
    .reverse()
    .map((e) =>
      e.kind === "moved"
        ? `block ${e.ledger} move ${xlm(e.d.amount, e.coin)} → ${poolName(e.d.to)} by ${short(e.d.keeper)}`
        : `block ${e.ledger} exit ${xlm(e.d.amount, e.coin)} from ${poolName(e.d.pool)} by ${short(e.d.keeper)}`,
    );
  return { net: NET_LOWER, me: "", round: now, live: pools.some((p) => p.recordedAgo != null && p.recordedAgo < 600), watchers: seen ? seen.size : null, vaults: ids.length, withMoney: null, pools, recent };
}
const xlmPlain = (s: string | bigint) => `${num(Number(s) / 1e7, 2)} XLM`;

function wireWatcherBlock() {
  const pre = document.getElementById("term");
  if (!pre) return;
  let state: WatchState | null = null;
  let t = 0;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const draw = () => {
    if (!pre.isConnected) return clearInterval(timer);
    if (state) pre.textContent = screen(state, still ? 0 : t++, false);
  };
  const timer = setInterval(draw, 200);
  const load = async () => {
    if (!pre.isConnected) return;
    const s = await safe(watcherView());
    if (s) state = s;
    else if (!state) pre.textContent = `Couldn't read the chain just now. The ${NET_LOWER} RPC may be busy.`;
    const c = document.getElementById("watchers-count");
    if (c && state)
      c.innerHTML =
        state.watchers == null
          ? `<span class="wdot live" aria-hidden="true"></span>Watchers are recording pools now.`
          : `<span class="wdot live" aria-hidden="true"></span><span><b>${state.watchers}</b> watcher${state.watchers === 1 ? "" : "s"} recorded pools in the last 6 hours${seenList()}</span>`;
    const list = document.getElementById("watchers-list");
    const m = cache["watchers:seen"]?.v as Map<string, number> | undefined;
    if (list && m && state)
      list.innerHTML = `<ul class="timeline">${[...m.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([who, l]) => `<li class="good">${accountLink(who)} <span class="small muted">last recorded a pool at ${blockLink(l)}, ${agoWords(Math.max(0, state!.round - l))}</span></li>`)
        .join("")}</ul>`;
    draw();
    setTimeout(load, 20_000);
  };
  load();
}
const seenList = () => {
  const m = cache["watchers:seen"]?.v as Map<string, number> | undefined;
  return m?.size ? `: ${[...m.keys()].map(accountLink).join(", ")}` : "";
};

// ---------- watchers tab ----------

function watchers() {
  if (!isDeployed) {
    main().innerHTML = `<section class="block"><h2>Watchers</h2>${mainnetNotDeployedCard()}</section>`;
    return;
  }
  main().innerHTML = `
    <section class="block flat watchers-page">
      <div class="micro">Watchers</div>
      <h2>Run a watcher, see who's watching</h2>
      <p class="muted" style="max-width:720px">A watcher is a small program that checks every Hatch vault every few seconds and sends the exit or move when a rule is true. It pays network fees and earns 0.1 XLM per move. It can't take anything: each vault checks every request itself.</p>

      <div class="micro" style="margin-top:28px">How a watcher knows your rules</div>
      <ol class="steps-plain">
        <li><b>You sign your rules in this app.</b> They're stored in your own vault contract on Stellar, not on any server.</li>
        <li><b>A watcher lists every vault</b> from Hatch's factory contract (${contractLink(A.factory)}). Contract addresses are built into the watcher image, so it needs no account here and never talks to this website.</li>
        <li><b>It reads each vault's rules and asks the vault itself</b> whether a warning sign is true or a move pays. Only then does it send a transaction.</li>
        <li><b>Your vault checks the rule again on-chain.</b> If it isn't true right now, the request is refused. Exits only ever pay your wallet.</li>
      </ol>

      <div class="watch-block" style="margin-top:32px">
        <div class="watch-copy">
          <div class="micro">Working right now</div>
          <p id="watchers-count" class="watch-count" aria-live="polite"><span class="sk w40"></span></p>
          <div id="watchers-list"></div>
          <p class="small muted">Counted from the chain: accounts that recorded a pool snapshot at any pool's latest record or its last 6 hourly ones. Anyone running a watcher appears here within an hour.</p>
        </div>
        <figure class="term-wrap">
          <pre class="term" id="term" aria-label="A watcher's live screen, drawn from the chain right now"></pre>
          <figcaption class="small muted">The screen \`docker compose exec watcher node bot/view.ts\` opens, drawn here from the chain.</figcaption>
        </figure>
      </div>

${A.shield ? shieldHtml() : ""}

      <section style="margin-top:40px">
        <div class="micro">Build your compose file</div>
        <p class="muted" style="max-width:720px">Pick your settings and download a ready compose.yml. It never contains your key: that stays in a .env file or your shell.</p>
        <form id="cb" class="cb-grid">
          <label class="field">Name of this watcher<input type="text" name="name" value="hatch-watcher" pattern="[a-z0-9][a-z0-9_.-]*" spellcheck="false" /></label>
          <label class="field">Stellar RPC<input type="text" name="rpc" value="${esc(net.rpcUrl)}" spellcheck="false" /></label>
          <label class="field">Backup RPC (optional)<input type="text" name="fallback" placeholder="https://…" spellcheck="false" /></label>
          <label class="field">If it stops<select name="restart"><option value="always">Restart it, always</option><option value="unless-stopped">Restart it, unless I stopped it</option></select></label>
          <fieldset class="field cb-key"><legend>Where your watcher's key lives</legend>
            <label class="row"><input type="radio" name="key" value="env" checked /> A .env file next to compose.yml (recommended)</label>
            <label class="row"><input type="radio" name="key" value="shell" /> A variable in my shell (nothing on disk)</label>
          </fieldset>
        </form>
        <div class="cb-out">
          <pre class="term term-file" id="cb-yaml" aria-label="Your compose.yml"></pre>
          <div class="row"><button type="button" id="cb-dl">Download compose.yml</button><button type="button" class="ghost" id="cb-copy">Copy</button></div>
          <div class="micro" style="margin-top:20px">Then run</div>
          <div class="term-cmds" id="cb-cmds" role="group" aria-label="Commands to run your watcher"></div>
        </div>
      </section>

      <section style="margin-top:40px">
        <div class="micro">Every step, and options without the CLI</div>
        ${watcherSteps()}
      </section>
    </section>`;
  wireWatcherBlock();
  wireComposeBuilder();
  if (A.shield) loadShields();
}

/** Money already in Blend, guarded without a vault: hatch_shield on an OpenZeppelin smart wallet. */
function shieldHtml() {
  const rule = `add_context_rule(
  CallContract(<pool>), "hatch shield", None, [],
  { ${A.shield}: { pool: <pool>, asset: <coin>,
      exit_status: 4, price_jump_bps: 5000 } })`;
  return `
      <section style="margin-top:40px">
        <div class="micro">Already in Blend? The Hatch shield</div>
        <p class="muted" style="max-width:720px">If your money already sits in a Blend pool from an OpenZeppelin smart wallet, you don't have to move it into a vault. Add one rule to your wallet: no signer, only that pool, checked by Hatch's shield policy (${contractLink(A.shield)}). After that, a watcher may withdraw your position back to your own wallet, and only while the pool shows a public warning sign. The rule allows nothing else: no borrowing, no other coins, no paying anyone.</p>
        <ol class="steps-plain">
          <li><b>A watcher sees a warning sign</b> (a frozen pool, a price jump, a share-value drop, or new pool code) and arms your shield. Arming checks the pool on-chain and lasts about 5 minutes.</li>
          <li><b>It asks the pool to send your money to your wallet.</b> The pool asks your wallet, your wallet runs the shield, and the shield allows only a withdrawal to you while armed.</li>
        </ol>
        <p class="small muted" style="margin-top:12px">Shielded wallets on ${NET_LOWER}: <b id="shield-count">…</b></p>
        <div id="shield-list" class="small"></div>
        <div class="micro" style="margin-top:16px">The rule your wallet adds</div>
        <pre class="term term-file" aria-label="The rule a wallet adds">${esc(rule)}</pre>
        <p class="small muted">Watchers run the shield for every wallet that adds it; no sign-up. Adding the rule takes a smart wallet with OpenZeppelin's smart-account contract (${esc("stellar-accounts")} 0.8).</p>
      </section>`;
}
async function loadShields() {
  const n = Number((await safe(read(A.shield, "count", []))) ?? 0);
  const gs: [string, number][] = n ? ((await safe(read(A.shield, "guards", [h.u32(0), h.u32(n)]))) ?? []) : [];
  // a guard its owner removed reads as none
  const live = (await Promise.all(gs.map(async ([w, r]) => ({ w, g: await safe(read(A.shield, "guard", [h.addr(w), h.u32(r)])) })))).filter((x) => x.g) as { w: string; g: any }[];
  const c = document.getElementById("shield-count");
  if (c) c.textContent = String(live.length);
  const l = document.getElementById("shield-list");
  if (l) l.innerHTML = live.length ? `<ul class="plain">${live.map(({ w, g }) => `<li>${contractLink(w)} guards its ${g.params.asset === XLM ? "XLM" : "coin"} in ${esc(poolName(g.params.pool))}</li>`).join("")}</ul>` : "";
}

function composeYaml(o: { name: string; rpc: string; fallback: string; restart: string }) {
  const name = /^[a-z0-9][a-z0-9_.-]*$/.test(o.name) ? o.name : "hatch-watcher";
  return `# Hatch watcher, built at ${SITE_URL}/#/watchers
# Your key is never in this file: it comes from .env or your shell.
services:
  watcher:
    image: ${IMAGE}
    container_name: ${name}
    restart: ${o.restart === "unless-stopped" ? "unless-stopped" : "always"}
    environment:
      HATCH_BOT_SECRET: \${HATCH_BOT_SECRET:?set HATCH_BOT_SECRET in .env or your shell}
      HATCH_RPC: ${JSON.stringify(o.rpc.trim() || net.rpcUrl)}
${o.fallback.trim() ? `      HATCH_RPC_FALLBACK: ${JSON.stringify(o.fallback.trim())}\n` : ""}`;
}

function wireComposeBuilder() {
  const f = document.getElementById("cb") as HTMLFormElement | null;
  if (!f) return;
  const val = () => {
    const g = (n: string) => (f.elements.namedItem(n) as HTMLInputElement).value;
    return { name: g("name"), rpc: g("rpc"), fallback: g("fallback"), restart: g("restart"), key: (f.querySelector("input[name=key]:checked") as HTMLInputElement).value };
  };
  const draw = () => {
    const o = val();
    const yaml = composeYaml(o);
    $("#cb-yaml").textContent = yaml;
    const keyCmd = isMainnet ? "stellar keys generate my-watcher" : "stellar keys generate my-watcher --network testnet --fund";
    const cmds =
      o.key === "env"
        ? [keyCmd, 'echo "HATCH_BOT_SECRET=$(stellar keys show my-watcher)" > .env', "docker compose up -d", "docker compose exec watcher node bot/view.ts"]
        : [keyCmd, 'export HATCH_BOT_SECRET="$(stellar keys show my-watcher)"', "docker compose up -d", "unset HATCH_BOT_SECRET", "docker compose exec watcher node bot/view.ts"];
    $("#cb-cmds").innerHTML =
      `<div class="term-line"><span class="term-prompt" aria-hidden="true">#</span><code>put compose.yml in an empty folder, then from that folder:</code></div>` +
      cmds.map((c) => `<div class="term-line"><span class="term-prompt" aria-hidden="true">$</span><code>${esc(c)}</code></div>`).join("") +
      `<button type="button" class="small" data-copy="${esc(cmds.join("\n"))}">Copy commands</button>`;
    ($("#cb-copy") as HTMLElement).dataset.copy = yaml;
  };
  f.addEventListener("input", draw);
  f.addEventListener("change", draw);
  $("#cb-dl").onclick = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([composeYaml(val())], { type: "text/yaml" }));
    a.download = "compose.yml";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  ($("#cb-copy") as HTMLElement).setAttribute("data-copy", "");
  draw();
}

function heroPill(ws: WatcherStatus, fetchedAt = Date.now()) {
  const hero = document.getElementById("hero-watcher");
  if (hero)
    hero.innerHTML = `<span class="pill ${watcherStatePill(ws.state)}"><span class="wdot ${ws.state}" aria-hidden="true"></span>${watcherStateLabel(ws.state)}${
      ws.newest?.ledger ? ` · checked ${agoSpan(ws.newest.ledger, ws.nowLedger, fetchedAt)}` : ""
    }</span>`;
}

function howHtml() {
  return `
    <p class="muted" style="max-width:680px">You don't hand your money to a company. You get your own small contract on Stellar that follows rules only you can change. Think of it as a piggy bank with a fire alarm.</p>
    <dl class="kv small">
      <dt>Your rules</dt><dd class="muted">If a pool freezes, a price jumps past your limit, share value drops, or the pool's code changes, any watcher can get you out, and your vault checks the reason itself.</dd>
      <dt>AI alarm</dt><dd class="muted">A model trained on real pool history looks for attack patterns. It can only get you out with a math proof that your vault checks.</dd>
      <dt>You</dt><dd class="muted">Take some or all of it back to your wallet at any time, in one signature. If a pool is short of cash, you get what it has and the rest as cash comes back.</dd>
      ${A.shield ? `<dt>Already in Blend?</dt><dd class="muted">If a smart wallet holds your deposit, the <a href="#/watchers">Hatch shield</a> guards it where it is, with no vault.</dd>` : ""}
    </dl>
    <p class="small"><b>Can a watcher steal my money?</b> No. A watcher is like a night guard who can press the fire alarm but has no key. Your vault checks every request on-chain, and exits only ever pay your own wallet.</p>
    <p class="small muted">${ANTI_GRIEF}</p>`;
}

const ANTI_GRIEF =
  "A watcher can't bounce your money between pools to farm fees: each move needs the other pool to have really paid more, by the amount and for the time you set, then a 1-hour wait, and only as many moves a week as you allow. Each move costs 0.1 of your coin, and a move only happens if it should earn that back twice within a month. A whole exit costs at most 0.1 and never more than 1% of what it rescues.";

function watcherSteps() {
  const key = isMainnet ? "stellar keys generate my-watcher" : "stellar keys generate my-watcher --network testnet --fund";
  return `
    <p class="small muted" style="margin:0">Anyone can run a watcher. More watchers only add safety: each vault checks every request itself. Your watcher pays small network fees and earns 0.1 XLM per move it makes.</p>
    <ol class="steps3 small">
      <li>Install <a href="https://docs.docker.com/get-started/get-docker/" target="_blank" rel="noopener">Docker ↗</a> and the <a href="https://developers.stellar.org/docs/tools/cli/install-cli" target="_blank" rel="noopener">Stellar CLI ↗</a>.</li>
      <li><a href="/watcher/compose.yml" download="compose.yml">Download compose.yml</a> into an empty folder.</li>
      <li>Make a key just for your watcher (it only pays fees and never holds anyone's money):${copyBox(key)}${copyBox("stellar keys show my-watcher")}
        <span class="muted">No CLI? In <a href="https://lab.stellar.org/account/create" target="_blank" rel="noopener">Stellar Lab ↗</a>, generate a keypair${isMainnet ? "" : " and fund it with Friendbot"}, then copy the secret key (starts with S). Use a new key, never your wallet's.</span></li>
      <li>Put it in a <code>.env</code> file next to compose.yml:${copyBox("HATCH_BOT_SECRET=S...")}</li>
      <li>Start it:${copyBox("docker compose up -d")}</li>
      <li>Check it's running:${copyBox("docker compose logs -f")}
        <span class="muted">Within a minute you'll see <code>autopilot watcher</code> and your address, then pool records with explorer links. "not now" lines are normal: no rule was true, so nothing was sent. Stop it with <code>docker compose down</code>.</span></li>
    </ol>
    ${REPO_URL ? `<p class="small">${repoLink("Watcher source ↗")}</p>` : ""}`;
}

function trustHtml() {
  const wait = isMainnet ? "at least a day" : "about 5 minutes on testnet";
  return `<dl class="kv small">
    <dt>Audits</dt><dd class="muted">Not audited. No outside firm has reviewed Hatch's contracts. The pools run Blend's own audited code. ${isMainnet ? "" : "Testnet only: use test XLM."}</dd>
    <dt>Your money</dt><dd class="muted">Only your wallet can withdraw or change your rules. Watchers can only make moves your rules allow, and exits pay only your wallet. Hatch's contracts have no upgrade function.</dd>
    <dt>If watchers stop</dt><dd class="muted">Contracts can't act on their own, so with no watcher running, nothing moves your money or gets you out until someone does. You can always withdraw yourself, and anyone can <a href="#/watchers">run a watcher</a> that triggers the public rules. AI exits also need Hatch's own watcher, because only it can make the proofs today.</dd>
    ${isMainnet ? "" : `<dt>Prices on testnet</dt><dd class="muted">Harbor and Meadow use Hatch's test price feed, which follows the real XLM price on Stellar's exchange, moving at most 5% an hour so an update never looks like an attack. Storm, the fire-drill pool, keeps a fixed price.</dd>`}
    <dt>Proof setup</dt><dd class="muted">Hatch ran the proof system's one-time setup alone. Anyone who got its secret could fake AI alarms, but a fake alarm can only send your money back to your wallet: you'd lose some interest, never your deposit. AI-alarm exits pay watchers nothing, so faking one earns nothing. Turning off the AI exit stops it.</dd>
    <dt>The AI model</dt><dd class="muted">Trained on 7 days of real Blend history (all the public Stellar RPC keeps) plus made-up attacks. New vaults pin the model live when they're created, so a new model needs your say-so. Only Hatch's admin key can propose one, and it goes live after a public wait (${wait}).<span id="trust-model"></span></dd>
    ${REPO_URL ? `<dt>Source</dt><dd>${repoLink("Code on GitHub ↗")} · <a href="${REPO_URL}/issues" target="_blank" rel="noreferrer">Report a problem ↗</a></dd>` : ""}
  </dl>`;
}

// ---------- rules form (shared by set up and the dashboard) ----------

type Draft = { pools: string[]; gain: number; hold: number; moves: number; jump: number; ai: boolean; amt: number };
let draft: Draft | null = null; // kept while the user connects a wallet, so the form comes back as they left it

const HOLDS: [number, string][] = [[1440, "2 hours"], [8640, "12 hours"], [51840, "3 days"]];
const holdWords = (l: number) => HOLDS.find(([v]) => v === l)?.[1] ?? `${num(l / LEDGERS_PER_HOUR, 1)} hours`;
const fromRules = (r: any, amt = 0): Draft => ({
  pools: [...r.pools],
  gain: Number(r.min_gain_bps),
  hold: Number(r.min_hold),
  moves: Number(r.max_moves_week),
  jump: Number(r.price_jump_bps),
  ai: !!r.ai_exit,
  amt,
});
function initialDraft(views: PoolView[], r: any): Draft {
  const d: Draft = r
    ? fromRules(r)
    : draft ?? { pools: views.filter((p) => !warningSigns(p).length).map((p) => p.id), gain: 50, hold: 1440, moves: 3, jump: 5000, ai: true, amt: 100 };
  const pick = query("pool");
  if (pick && POOLS.includes(pick) && !d.pools.includes(pick)) d.pools = [...d.pools, pick];
  return d;
}

function readForm(): Draft {
  const v = (id: string) => Number(($(id) as HTMLInputElement | null)?.value ?? 0);
  return {
    pools: [...document.querySelectorAll<HTMLInputElement>('input[name="pool"]:checked')].map((i) => i.value),
    gain: v("#gain"),
    hold: v("#hold"),
    moves: v("#moves"),
    jump: v("#jump"),
    ai: ($("#ai") as HTMLInputElement).checked,
    amt: v("#amt"),
  };
}

// Pin the AI model live today, so a newly proposed model needs the owner's say-so.
async function modelPin(existing?: Uint8Array | null): Promise<xdr.ScVal> {
  const pin = existing ?? (await read(A.zk, "current", [])); // a failed read must not create an unpinned vault
  return pin ? h.bytes(pin) : xdr.ScVal.scvVoid();
}
/** `keep`: the vault's own rules, when only the AI model changes. `peg`: the vault's peg rule; leave undefined for vaults made before it existed (their rules have no such field). */
function rulesVal(d: Draft, pin: xdr.ScVal, peg?: number, keep?: { cooldown: number; exit_status: number; tip: bigint }) {
  return h.struct({
    ...(peg === undefined ? {} : { peg_bps: h.u32(peg) }),
    ai_exit: xdr.ScVal.scvBool(d.ai),
    cooldown: h.u32(Number(keep?.cooldown ?? LEDGERS_PER_HOUR)),
    exit_status: h.u32(Number(keep?.exit_status ?? 4)),
    max_moves_week: h.u32(d.moves),
    min_gain_bps: h.u32(d.gain),
    min_hold: h.u32(d.hold),
    model_pin: pin,
    pools: h.vec(d.pools.map(h.addr)),
    price_jump_bps: h.u32(d.jump),
    tip: h.i128(BigInt(keep?.tip ?? 1_000_000n)),
  });
}

const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} or ${xs[xs.length - 1]}`);
function rulesSentence(d: Draft) {
  if (!d.pools.length) return `<b>Pick at least one pool.</b> Your money can only ever sit in a pool on your list.`;
  const moves =
    d.pools.length < 2
      ? "With one pool on your list, watchers never move it. Tick a second pool to let them chase a better rate."
      : `Watchers may move it only to a pool on that list that really paid at least <b>${pct(d.gain)} a year more</b> over <b>${holdWords(d.hold)}</b>, at most <b>${d.moves} time${d.moves === 1 ? "" : "s"} a week</b>, and only if the move should earn back its 0.1 ${COIN} fee twice within a month.`;
  return `Your ${COIN} may sit only in <b>${esc(list(d.pools.map(poolName)))}</b>, or come back to your wallet.
    ${moves}
    It comes back to your wallet if a pool freezes, a price jumps by <b>${pct(d.jump, 0)}</b> or more between two checks, share value drops, ${COIN === "USDC" ? `the pool prices USDC <b>${pct(PEG_BPS, 0)} or more away from $1</b>, ` : ""}or the pool's code changes${d.ai ? ", <b>or the AI watcher proves an attack pattern</b>" : ""}.`;
}

// the YieldBlox fake price, as the pool itself saw it
const ybSteps: any[] = (trace as any).steps;
const ybPrices = ybSteps.map((s) => s.price_pool).filter((x) => x != null);
const YB_JUMP_BPS = (ybPrices[ybPrices.length - 1] / ybPrices[0] - 1) * 10_000;
const CONTAGION =
  "In a lending pool, everyone's deposits back everyone's loans. The attacker made USTRY, a small token in the same pool, look 100 times more valuable, used it as collateral, and borrowed 61 million XLM that savers had deposited. When the fake price vanished, the XLM savers took the loss, though they never held USTRY. Hatch watches every price in your pool, not just XLM's.";
const ybDana = (autopilotReplay as any).people.find((p: any) => p.name === "Dana");
const ybCarol = (autopilotReplay as any).people.find((p: any) => p.name === "Carol");
const ybFirstBorrow: number = (autopilotReplay as any).first_borrow_ledger;

function replayCheck(d: Draft, setup = false) {
  const q = "<b>Would these rules have saved you in the YieldBlox attack (Feb 2026)?</b><br />";
  const more = ` <a href="#/record">See the replay</a>`;
  const late = ybCarol.exit_ledger - ybFirstBorrow;
  let v: string;
  if (!d.pools.length) v = `<span class="bad-text">No.</span> Pick at least one pool first: rules only protect money that's in a pool.`;
  else if (setup && !(d.amt > 0)) v = `<span class="bad-text">No.</span> Nothing to protect yet: enter an amount.`;
  else if (YB_JUMP_BPS >= d.jump) // the vault's rule is "jumped by the limit or more"
    v = `<span class="good-text">Yes.</span> The fake price jumped ${pct(YB_JUMP_BPS, 0)} in one step, past your ${pct(d.jump, 0)} limit, so the public rule gets you out at ${blockLink(ybDana.exit_ledger, true)}, ${ybFirstBorrow - ybDana.exit_ledger} blocks before the attacker's first borrow.`;
  else if (d.ai) v = `<span class="amber-text">Partly.</span> Your price limit wouldn't fire. Only the AI alarm would, ${late} blocks after the first borrow. In the replay cash was still left, so everything came back, but a faster drain could leave you short.`;
  else v = `<span class="bad-text">No.</span> Neither your price limit nor the AI alarm fires before the drain.`;
  return `<div class="soft small">${q}${v}${more}</div>`;
}

function rulesFields(views: PoolView[], d: Draft, n: (i: number) => string) {
  const opt = (cur: number, xs: [number, string][]) => xs.map(([v, l]) => `<option value="${v}" ${cur == v ? "selected" : ""}>${l}</option>`).join("");
  return `
    <div class="card stack">
      <div class="micro">${n(0)}Choose pools</div>
      <p class="small muted">Your money only ever sits in one of these, or comes back to you. "Rate" is what one share really grew by, measured on-chain.</p>
      <div>${views
        .map(
          (p) => `
        <label class="choice"><input type="checkbox" name="pool" value="${p.id}" ${d.pools.includes(p.id) ? "checked" : ""} />
          <span><b>${esc(poolName(p.id))}</b> ${contractLink(p.id)}<br /><span class="small muted">${esc(POOL_ABOUT[p.id] ?? "")}</span><br />
          <span class="small">Rate: <span class="nowrap">${p.earnedBps != null ? `${pct(p.earnedBps)} a year` : "measuring"}</span> · ${pct(p.util, 0)} lent out${skewed(p) ? ` · <span class="amber-text">skewed testnet rate</span>` : ""}</span><br />${riskLabel(p)} ${reviewBadge(p)}</span></label>`,
        )
        .join("")}</div>
    </div>
    <div class="card stack">
      <div class="micro">${n(1)}Set rules</div>
      <div class="grid g3">
        <div><label class="field" for="gain">Move only if at least ${tip("How much more a year the other pool must have really paid, measured over the waiting time. Smaller moves aren't worth the risk of switching.")}</label>
          <select id="gain">${opt(d.gain, [[25, "0.25% a year better"], [50, "0.5% a year better"], [100, "1% a year better"], [200, "2% a year better"]])}</select></div>
        <div><label class="field" for="hold">…and it paid more for ${tip("The other pool must have paid more over this whole stretch, not just for a moment, so a pool that briefly spikes can't pull you in.")}</label>
          <select id="hold">${opt(d.hold, HOLDS)}</select></div>
        <div><label class="field" for="moves">At most</label>
          <select id="moves">${opt(d.moves, [[1, "1 move a week"], [3, "3 moves a week"], [7, "7 moves a week"]])}</select></div>
      </div>
      <p class="small muted">Each move pays the watcher bot that does it 0.1 ${COIN}, from your vault. After a move your vault waits at least an hour before the next.</p>
      <div class="micro" style="margin-top:20px">What gets you out</div>
      <div class="choice locked"><input type="checkbox" checked disabled aria-label="Public warning signs, always on" /><span><b>Public warning signs</b> (always on)<br /><span class="small muted">The pool is frozen · a price in the pool jumps by
        <select id="jump" aria-label="Price jump limit" class="inline">${opt(d.jump, [[2000, "20%"], [5000, "50%"], [10000, "100%"]])}</select>
        or more between two checks · the value of each share drops · the pool's code changes after you go in.</span></span></div>
      <label class="choice"><input type="checkbox" id="ai" ${d.ai ? "checked" : ""} /><span><b>Also let the AI watcher get me out</b> (recommended)<br /><span class="small muted">A model trained on real Blend history watches for attack patterns: fake prices, drained cash, runs, bad debt. It can only get you out by proving, with a zero-knowledge proof your vault checks, that the model alarmed on the pool's real recorded history. It can't send money anywhere but your wallet. <a href="#/record">How well it does</a></span></span></label>
    </div>`;
}

/** Keeps the plain-English summary and the replay check in step with the form. */
function wireSummary() {
  const f = $("#f");
  const upd = () => {
    const d = readForm();
    if (!vaultId) draft = d;
    $("#sum").innerHTML = rulesSentence(d);
    $("#yb").innerHTML = replayCheck(d, !!$("#amt"));
  };
  f.addEventListener("input", upd);
  f.addEventListener("change", upd);
  upd();
}

/** First-time flow: used by #/setup (with or without a wallet) and by the dashboard before a vault exists. */
async function setupFlow(title: string) {
  main().innerHTML = `<div class="micro">Set up</div><h2>${title}</h2>${skeletonCards(3)}`;
  const views = await allPools();
  const d = initialDraft(views, null);
  const bal = me ? await walletBalance() : null;
  const step = (i: number) => `Step ${i + 1} of 3 · `;
  main().innerHTML = `
    <div class="micro">Set up</div>
    <div class="row between"><h2 style="margin:0">${title}</h2>${coinSwitch()}</div>
    <p class="muted">${me ? `Two signatures: one creates your own vault contract with these rules, one moves your ${COIN} in.` : "Try it without a wallet: change anything below and see exactly what you'd sign. You connect a wallet only when you deploy."}</p>
    <ol class="stepper" aria-label="Steps"><li>Choose pools</li><li>Set rules</li><li>Deploy &amp; deposit</li></ol>
    <form id="f" class="stack" novalidate>
      ${rulesFields(views, d, step)}
      <div class="card stack">
        <div class="micro">${step(2)}Deploy &amp; deposit</div>
        <label class="field" for="amt">How much ${COIN} to put in</label>
        <div class="row"><input id="amt" type="number" min="1" step="any" value="${d.amt}" inputmode="decimal" aria-describedby="amt-err" style="flex:1;min-width:120px" />${bal !== null ? `<button type="button" class="ghost small" data-max="#amt" data-max-val="${maxAmount(bal, feeKeep())}">Max</button>` : ""}</div>
        <p class="small bad-text" id="amt-err" role="alert" hidden></p>
        <p class="small muted">${bal !== null ? `You have ${xlm(BigInt(bal))}.${COIN === "XLM" ? " Keep a few XLM for fees." : ""}` : "Keep a few XLM in your wallet for fees."}</p>${COIN === "USDC" && me ? usdcHelp(bal) : ""}
        <div class="soft"><div class="micro">What you'd sign</div><p class="small" id="sum" style="margin:6px 0 0"></p></div>
        <div id="yb"></div>
        <div class="row between"><span class="muted small">${me ? "Your wallet shows each request before you sign." : "Nothing is signed until you approve it in your wallet."}</span>
          <button id="go" type="submit">${me ? "Deploy my vault" : "Connect wallet to deploy"}</button></div>
      </div>
    </form>`;
  wireSummary();
  $("#f").onsubmit = (e) => {
    e.preventDefault();
    draft = readForm();
    const err = amountError(draft.amt, bal, feeKeep());
    const box = $("#amt-err");
    box.hidden = !err;
    box.textContent = err ?? "";
    if (err) return ($("#amt") as HTMLInputElement).focus();
    if (!me) return walletHelp();
    busy($("#go") as HTMLButtonElement, "Check your wallet…", () => deploy(views, draft!));
  };
}

/** XLM to leave for network fees; a USDC vault pays them from the XLM balance instead. */
const feeKeep = () => (COIN === "XLM" ? 20 : 0);
/** Test USDC is Hatch's own testnet dollar (not Circle's): its issuer keeps a standing offer on
 *  Stellar's exchange, so anyone can trade test XLM for it in one signed transaction. */
function usdcHelp(bal: string | bigint | null) {
  if (bal !== null && BigInt(bal) >= 10_000_000n) return "";
  return `<div class="soft small" style="margin-top:8px">You need test USDC: Hatch's own test dollar, which Harbor and Meadow lend out. <button type="button" class="ghost small" id="get-usdc">Trade 100 test XLM for it</button><br /><span class="muted">One trade on Stellar's exchange at 9 XLM per USDC, signed in your wallet. It also adds test USDC to your wallet's list of assets.</span></div>`;
}
async function getUsdc() {
  const usd = new Asset("HUSDC", A.usdc_issuer);
  const tx = new TransactionBuilder(await h.server(net).getAccount(me), { fee: "100000", networkPassphrase: net.passphrase })
    .addOperation(Operation.changeTrust({ asset: usd }))
    .addOperation(Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: "100", destination: me, destAsset: usd, destMin: "10", path: [] }))
    .setTimeout(120)
    .build();
  const { signedTxXdr } = await wallet.signTransaction(tx.toXDR());
  const r = await h.send(net, TransactionBuilder.fromXDR(signedTxXdr, net.passphrase));
  forgetWallet();
  toast(`Done: test USDC is in your wallet. ${txLink(r.hash)}`);
  route();
}
const maxAmount = (bal: string | bigint, keep: number) => Math.max(0, Math.floor(Number(bal) / 1e7 - keep));
/** Why an amount can't be put in, or null. `bal` is the wallet balance in stroops, if known. */
function amountError(amt: number, bal: string | bigint | null, keep = 20): string | null {
  if (!Number.isFinite(amt)) return `Enter how much ${COIN} to put in.`;
  if (amt <= 0) return `Enter an amount over 0 ${COIN}.`;
  if (amt < 1) return `Enter at least 1 ${COIN}. Smaller amounts can't cover the 0.1 ${COIN} watcher fee for a move.`;
  // keep: creating a vault costs network fees (about 17 test XLM in our run); a deposit, a few
  if (bal !== null && amt > maxAmount(bal, keep))
    return keep ? `Enter at most ${num(maxAmount(bal, keep), 0)} XLM. Keep about ${keep} XLM in your wallet for network fees.` : `You have ${num(maxAmount(bal, 0), 2)} ${COIN}.`;
  return null;
}

const bestPool = (views: PoolView[], pools: string[]) =>
  views.filter((p) => pools.includes(p.id) && (p.status ?? 9) <= 1).sort((a, b) => (b.earnedBps ?? -1) - (a.earnedBps ?? -1))[0]?.id ?? pools[0];
const toStroops = (amt: number) => BigInt(Math.round(amt * 1e7));

async function deploy(views: PoolView[], d: Draft) {
  if (!d.pools.length) throw new Error("Pick at least one pool.");
  if (!vaultKnown) await lookUpVault();
  if (vaultId) throw new Error(`You already have a ${COIN} vault. Open your dashboard.`);
  const done: string[] = [];
  const res = await submit(A.factory, "create", [h.addr(me), h.addr(ASSET), rulesVal(d, await modelPin(), COIN === "USDC" ? PEG_BPS : 0)]);
  vaultId = await read(A.factory, "vault_of", [h.addr(me), h.addr(ASSET)]);
  done.push(`vault created (${txLink(res.hash)})`);
  try {
    const amount = toStroops(d.amt);
    if (amount > 0n) {
      const best = bestPool(views, d.pools);
      const r2 = await submit(vaultId!, "deposit", [h.i128(amount), h.addr(best)]);
      done.push(`${xlm(amount)} in ${esc(poolName(best))} (${txLink(r2.hash)})`);
    }
    toast(`Done: ${done.join(", ")}.`, 10000);
  } finally {
    // the vault exists now, so even if the deposit failed the dashboard is where to retry it
    draft = null;
    forgetWallet();
    go("#/dashboard");
  }
}

async function setup() {
  if (!isDeployed) {
    main().innerHTML = `<div class="micro">Set up · ${NET_LABEL}</div><h2>Mainnet isn't live yet</h2>${mainnetNotDeployedCard()}`;
    return;
  }
  if (me && vaultId) return void location.replace(`#/dashboard${location.hash.includes("?") ? "?" + location.hash.split("?")[1] : ""}`);
  await setupFlow("Set up your vault");
}

// ---------- dashboard ----------

async function dashboard() {
  if (!isDeployed) {
    main().innerHTML = `<div class="micro">Dashboard · ${NET_LABEL}</div><h2>Mainnet isn't live yet</h2>${mainnetNotDeployedCard()}`;
    return;
  }
  if (!me) return void location.replace("#/setup");
  if (!vaultKnown) await lookUpVault();
  if (!vaultId) return setupFlow("Welcome. Let's set up your vault.");
  main().innerHTML = `<div class="micro">Dashboard</div><h2>Your vault</h2>${skeletonCards(2)}`;
  const [info, value, warning, views, bal, events, ws, flags] = await Promise.all([
    read(vaultId, "info"),
    safe(read(vaultId, "value")),
    // what the vault itself says: a reason number, null for no warning, undefined if the read failed
    read(vaultId, "warning").then((x) => (x == null ? null : Number(x)), () => undefined),
    allPools(),
    walletBalance(),
    safe(vaultEvents(vaultId)).then((x) => x ?? []),
    safe(watcherStatus()),
    safe(reviewFlags()).then((x) => x ?? []),
  ]);
  const work = ws ? await recentWatcherWork(ws.vaultIds).catch(() => []) : [];
  const phase = ["Idle", "Active", "Exiting"][Number(info.phase)]; // numbered enum on-chain
  const pool: string | null = info.pool ?? null;
  const p = pool ? views.find((v) => v.id === pool) ?? (await poolData(pool)) : null;
  // read-only parts show on-chain rules only; a ?pool= pick lives only in the unsigned form
  const d = info.rules ? fromRules(info.rules) : initialDraft(views, null);
  const pick = query("pool");
  const addPick = pick && POOLS.includes(pick) && !d.pools.includes(pick) ? pick : null;
  const mine = views.filter((v) => d.pools.includes(v.id));
  const poolPoke = pool && ws ? ws.pokes.find((x) => x.pool === pool) ?? null : null;
  const fetchedAt = Date.now();
  const watcherNote = ws
    ? `<div class="watcher-line" id="dash-watcher"><span class="wdot ${ws.state}" aria-hidden="true"></span><span><b>${watcherStateLabel(ws.state)}</b> · ${
        poolPoke?.ledger
          ? `${esc(poolName(pool!))} checked ${agoSpan(poolPoke.ledger, ws.nowLedger, fetchedAt)} (${blockLink(poolPoke.ledger)})`
          : ws.newest?.ledger
            ? `last check ${agoSpan(ws.newest.ledger, ws.nowLedger, fetchedAt)} (${blockLink(ws.newest.ledger)})`
            : "no snapshots recorded yet"
      } · ${ws.vaultCount} vault${ws.vaultCount === 1 ? "" : "s"} listed (empty ones need no watching) · <span class="nowrap">auto-updates</span></span></div>`
    : "";
  const peg = Number(info.rules?.peg_bps ?? 0);
  // Explain why the bot stayed put + live status of every exit check on the current pool
  let checksHtml = "";
  if (pool && p) {
    const others = mine.filter((v) => v.id !== pool && v.earnedBps != null);
    const bestOther = others.sort((a, b) => (b.earnedBps ?? -1) - (a.earnedBps ?? -1))[0] ?? null;
    const diffBps = bestOther && p.earnedBps != null ? bestOther.earnedBps! - p.earnedBps : null;
    const movesThisWeek = (info.moves ?? []).filter((m: number) => !ws?.nowLedger || m + 120_960 > ws.nowLedger).length;
    const stayText =
      bestOther && diffBps !== null
        ? diffBps >= d.gain
          ? `${esc(poolName(bestOther.id))} pays +${pct(diffBps)} a year more. ${
              (bestOther.review?.verdict ?? 0) >= 2
                ? `No move: the signed AI review is stopping moves into it.`
                : movesThisWeek >= d.moves
                  ? `No move: your vault has used its ${d.moves} move${d.moves === 1 ? "" : "s"} for this week.`
                  : `Waiting for it to pay more for ${holdWords(d.hold)}, or for the hour between moves to pass.`
            }`
          : `Staying in <b>${esc(poolName(pool))}</b>: ${esc(poolName(bestOther.id))} pays ${diffBps >= 0 ? `+${pct(diffBps)}` : pct(diffBps)} a year vs here (needs <b>+${pct(d.gain)} a year</b> to move).`
        : `No other pool on your list has enough rate history yet to compare.`;
    const okStatus = p.status !== null && p.status < Number(info.rules.exit_status);
    const okPrice = p.priceMoveBps === null || p.priceMoveBps < d.jump;
    const okValue = !p.valueDrop;
    const unasked = warning === undefined; // no tick unless the vault itself said all is well
    const [okClass, okMark] = unasked ? ["", "?"] : ["ok", "✓"];
    const okCode = p.blendCode;
    checksHtml = `<div class="checks-box small">
      <div class="micro">Live checks on ${esc(poolName(pool))}</div>
      <div class="check-pills">
        <span class="cpill ${okStatus ? "ok" : "bad"}">${okStatus ? "✓" : "✕"} Status: ${esc(statusWords(p.status)[0])}</span>
        <span class="cpill ${okPrice ? okClass : "bad"}">${okPrice ? okMark : "✕"} Price move: ${p.priceMoveBps != null ? pct(p.priceMoveBps, 1) : unasked ? "couldn't check" : "0%"} / ${pct(d.jump, 0)}</span>
        <span class="cpill ${okValue ? okClass : "bad"}">${okValue ? okMark : "✕"} Share value: ${!okValue ? "dropped" : unasked ? "couldn't check" : "OK"}</span>
        <span class="cpill ${okCode ? "ok" : "bad"}">${okCode ? "✓" : "✕"} Code: ${okCode ? "Blend V2" : "changed"}</span>
        ${peg ? `<span class="cpill ${warning === 8 ? "bad" : warning === null ? "ok" : ""}">${warning === 8 ? "✕ USDC price: off $1" : warning === null ? "✓ USDC price: OK" : "? USDC price: couldn't check"}</span>` : ""}
        <span class="cpill ${d.ai ? "ai" : ""}">● AI watcher: ${d.ai ? "On" : "Off"}</span>
      </div>
      <div class="muted">${stayText} <span class="nowrap">(${movesThisWeek}/${d.moves} moves this week)</span></div>
    </div>`;
  }
  // a newer AI model is live than the one this owner approved
  const myModel = info.rules?.model_pin ? h.hex(info.rules.model_pin) : null;
  const newModel = d.ai && myModel && ws?.modelHash && ws.modelHash !== myModel ? ws.modelHash : null;
  const overlays: Record<string, ChartOverlay> = {};
  for (const v of mine) {
    const pk = ws?.pokes.find((x) => x.pool === v.id);
    const isOther = pool && v.id !== pool && p?.earnedBps != null;
    overlays[v.id] = {
      lastPokeLedger: pk?.ledger ?? null,
      markers: buildMarkers(v.id, work, flags),
      moveBarBps: isOther ? p!.earnedBps! + d.gain : null,
      moveBarDiffBps: isOther && v.earnedBps != null ? p!.earnedBps! + d.gain - v.earnedBps : null,
    };
  }
  const charts = await rateCharts(mine.map((v) => v.id), overlays).catch(() => "");
  const lastExit = events.find((e) => e.kind === "exited" && Number(e.d.reason) !== 7);
  const warned = phase === "Active" && warning != null;
  const status =
    warned ? `<span class="pill red">Warning sign</span>` : phase === "Active" && warning === undefined ? `<span class="pill amber">Couldn't check</span>` : phase === "Active" ? `<span class="pill green">✓ Protected</span>` : phase === "Exiting" ? `<span class="pill amber">Getting you out</span>` : `<span class="pill">Not in a pool</span>`;
  const statusTip = warned
    ? `Your vault sees a warning sign: ${REASONS[warning!] ?? "a rule fired"}. Any watcher can now get you out.`
    : phase === "Active" && warning === undefined
    ? "We couldn't ask your vault whether it sees a warning sign. Reload to try again."
    : phase === "Active"
      ? "Your money is in a pool on your list, and watchers check that pool around the clock."
      : phase === "Exiting"
        ? "A rule fired and your vault is bringing your money back. Watchers finish as soon as the pool has cash."
        : "Your vault holds no money in a pool right now.";
  main().innerHTML = `<div class="flat">
    <div class="row between"><div><div class="micro">Dashboard</div><h2 style="margin:0">Your ${COIN} vault</h2></div>${coinSwitch()}
      <span class="small muted">${contractLink(vaultId)} ${tip(`Your own vault contract on Stellar ${NET_LOWER}. Only you can withdraw from it, and it moves money only the way your rules allow.`)}</span></div>
    <section class="split">
      <div class="stack">
        <div class="row between"><span class="micro">In your vault</span><span>${status}${tip(statusTip)}</span></div>
        <div class="big">${value ? xlm(BigInt(value)) : `0 ${COIN}`}</div>
        <p class="small" style="margin:0">${
          pool
            ? `In <b>${esc(poolName(pool))}</b>, paying <b class="nowrap">${p?.earnedBps != null ? `${pct(p.earnedBps)} a year` : "(measuring)"}</b>${tip(`The pool's own rate${p?.earnedBps != null ? `, measured on-chain over the last ${num(p.earnedHours, 0)} hours` : ""}. Everyone in the pool earns the same rate.`)}`
            : `<span class="muted">Not in a pool: your money is in your wallet.</span>`
        }</p>
        ${warned ? `<p class="small bad-text" style="margin:0">Your vault sees a warning sign: ${esc(REASONS[warning!] ?? "a rule fired")}. Watchers can get you out now, and so can you.</p>` : ""}
        ${watcherNote}
        ${checksHtml}
        <div class="soft small">${
          lastExit
            ? `<b class="bad-text">Last alert:</b> got you out of ${esc(poolName(lastExit.d.pool))}, because ${esc(REASONS[lastExit.d.reason] ?? "a rule fired")}. ${blockLink(lastExit.ledger)}`
            : `<b>No alerts.</b> <span class="muted">Your vault hasn't had to get you out.</span>`
        }</div>
        <form id="add" class="row" novalidate>
          <label class="sr" for="add-amt">${COIN} to add</label>
          <input id="add-amt" type="number" min="1" step="any" placeholder="${COIN} to add" inputmode="decimal" style="flex:1;min-width:120px" />${bal !== null ? `<button type="button" class="ghost small" data-max="#add-amt" data-max-val="${maxAmount(bal, COIN === "XLM" ? 2 : 0)}">Max</button>` : ""}
          <button type="submit" id="add-go">Add ${COIN}</button>
        </form>
        <p class="small muted" style="margin:0">${bal !== null ? `Your wallet holds ${xlm(BigInt(bal))}.` : ""}</p>
        ${
          pool
            ? `<form id="take" class="row" novalidate>
          <label class="sr" for="take-amt">${COIN} to take out</label>
          <input id="take-amt" type="number" min="0" step="any" placeholder="${COIN} to take out" inputmode="decimal" style="flex:1;min-width:120px" />
          <button type="submit" class="ghost" id="take-go">Take out ${COIN}</button>
        </form>`
            : ""
        }
        <div class="row between">
          <span class="small muted">Everything back to your wallet, in one signature.</span>
          <button class="danger" id="withdraw" ${pool ? "" : "disabled"}>Withdraw everything</button>
        </div>
      </div>
      <div class="stack">
        <div class="row between"><span class="micro">Your rules</span><button type="button" class="ghost small" id="edit-open" aria-controls="edit" aria-expanded="${!!addPick}">${addPick ? "Close" : "Change"}</button></div>
        <dl class="kv">
          <dt>Pools</dt><dd>${esc(list(d.pools.map(poolName)))}</dd>
          <dt>Moves</dt><dd>when another pool paid ${pct(d.gain)} a year more for ${holdWords(d.hold)}, up to ${d.moves} a week${tip("Watcher bots make the move and earn ${xlm(BigInt(info.rules.tip))} from your vault for it. Your vault checks the rule itself before anything moves.")}</dd>
          <dt>Gets you out</dt><dd>if a price jumps by ${pct(d.jump, 0)} or more between two checks, the pool freezes, share value drops, ${peg ? `the pool prices USDC ${pct(peg, 0)} or more away from $1, ` : ""}or its code changes${tip("These public rules are always on. Any watcher can trigger them, and your vault checks them itself. Exits only ever pay your wallet.")}</dd>
          <dt>AI watcher</dt><dd><span class="pill ${d.ai ? "green" : ""}">${d.ai ? "On" : "Off"}</span>${tip("A model trained on real Blend history watches for attack patterns. It can only get you out with a zero-knowledge proof, checked by your vault, that the model alarmed on the pool's real recorded history.")}${d.ai ? `<div class="muted">${myModel ? `Trusts model ${contractLink(A.zk, `${myModel.slice(0, 8)}…`)}` : "Follows whichever model is live"}</div>` : ""}</dd>
        </dl>
        ${
          newModel
            ? `<div class="soft small stack"><span>A new AI model is live. Your vault only trusts the one you approved, ${contractLink(A.zk, `${myModel!.slice(0, 8)}…`)}. Switch to ${contractLink(A.zk, `${newModel.slice(0, 8)}…`)} to use the new one. AI alarms for the old model work only while a watcher still runs it.</span>
          <div class="row between"><span class="muted">One signature. Only the model changes.</span><button type="button" class="small" id="use-model">Switch model</button></div></div>`
            : ""
        }
      </div>
    </section>
    <section><details id="edit" ${addPick ? "open" : ""}>
      <summary><span class="micro">Change your rules</span></summary>
      <form id="f" class="stack" style="margin-top:16px">
        ${rulesFields(views, d, () => "")}
        <div class="card stack">
          <div class="soft"><div class="micro">What you'd sign</div><p class="small" id="sum" style="margin:6px 0 0"></p></div>
          <div id="yb"></div>
          <div class="row between"><span class="muted small">One signature. Your money stays where it is.</span><div class="row"><button type="button" class="ghost" id="edit-close">Cancel</button><button type="submit" id="save">Sign new rules</button></div></div>
        </div>
      </form>
    </details></section>
    <section class="stack">
      <div class="micro">What happened</div>
      ${events.length ? `<ul class="timeline">${events.map(eventLine).join("")}</ul>` : `<p class="muted">Nothing yet. Moves and exits show up here as they happen.</p>`}
    </section>
    <section class="stack">
      <div class="micro">Pools on your list${tip("Live data for each pool you allowed. Your vault moves you to the one that has really paid the most.")}</div>
      ${charts}
      <div class="table-wrap"><table class="cards-sm">
        <thead><tr><th>Pool</th><th>Rate a year</th><th>Lent out</th><th>Last checked</th><th>Review${tip(`An AI reviewer signs verdicts on each pool. A verdict can stop moves into a pool, never move money.`)}</th><th>Risk</th></tr></thead>
        <tbody>${mine
          .map((v) => {
            const pk = ws?.pokes.find((x) => x.pool === v.id);
            const checked = pk?.ledger ? `${agoSpan(pk.ledger, ws!.nowLedger, fetchedAt)}<div class="small muted">${blockLink(pk.ledger)}</div>` : `<span class="muted">—</span>`;
            return `<tr><td class="lead"><b>${esc(poolName(v.id))}</b>${v.id === pool ? ` <span class="pill indigo">Your money is here</span>` : ""}</td>
              <td data-label="Rate a year">${earnedCell(v)}</td><td data-label="Lent out">${pct(v.util, 0)}</td><td data-label="Last checked" class="small" data-pool-checked="${v.id}">${checked}</td><td data-label="Review">${reviewBadge(v)}</td><td data-label="Risk">${riskPill(v)}</td></tr>`;
          })
          .join("")}</tbody></table></div>
    </section></div>`;
  wireCharts(main());
  if (pick) history.replaceState(null, "", "#/dashboard");
  // .checked (not the attribute) so form.reset() returns to the on-chain rules
  if (addPick) ($(`input[name="pool"][value="${addPick}"]`) as HTMLInputElement).checked = true;
  const setToggle = (open: boolean) => {
    const b = $("#edit-open") as HTMLButtonElement;
    b.textContent = open ? "Close" : "Change";
    b.setAttribute("aria-expanded", String(open));
  };
  $("#edit-open").onclick = () => {
    const ed = $("#edit") as HTMLDetailsElement;
    ed.open = !ed.open;
    setToggle(ed.open);
    if (ed.open) ed.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };
  $("#edit-close").onclick = () => {
    const f = $("#f") as HTMLFormElement;
    f.reset();
    f.dispatchEvent(new Event("change"));
    ($("#edit") as HTMLDetailsElement).open = false;
    setToggle(false);
  };
  wireSummary();
  const refresh = () => {
    forgetWallet();
    route();
  };
  const switchBtn = document.getElementById("use-model") as HTMLButtonElement | null;
  if (switchBtn)
    switchBtn.onclick = () =>
      busy(switchBtn, "Check your wallet…", async () => {
        // sign exactly the model shown, and keep every other rule as it is on-chain
        const r = info.rules;
        const res = await submit(vaultId!, "set_rules", [rulesVal(d, h.bytes(h.unhex(newModel!)), r.peg_bps === undefined ? undefined : Number(r.peg_bps), r)]);
        toast(`Your vault now uses the new AI model. ${txLink(res.hash)}`);
        refresh();
      });
  $("#f").onsubmit = (e) => {
    e.preventDefault();
    busy($("#save") as HTMLButtonElement, "Check your wallet…", async () => {
      const nd = readForm();
      if (!nd.pools.length) throw new Error("Pick at least one pool.");
      const res = await submit(vaultId!, "set_rules", [rulesVal(nd, await modelPin(info.rules?.model_pin), info.rules?.peg_bps === undefined ? undefined : Number(info.rules.peg_bps))]);
      toast(`Rules saved. ${txLink(res.hash)}`);
      history.replaceState(null, "", "#/dashboard");
      refresh();
    });
  };
  $("#add").onsubmit = (e) => {
    e.preventDefault();
    busy($("#add-go") as HTMLButtonElement, "Check your wallet…", async () => {
      const raw = ($("#add-amt") as HTMLInputElement).value;
      const err = amountError(raw === "" ? NaN : Number(raw), bal, COIN === "XLM" ? 2 : 0);
      if (err) throw new Error(err);
      const amount = toStroops(Number(raw));
      const target = pool ? xdr.ScVal.scvVoid() : h.addr(bestPool(views, d.pools));
      const res = await submit(vaultId!, "deposit", [h.i128(amount), target]);
      toast(`Added ${xlm(amount)}. ${txLink(res.hash)}`);
      refresh();
    });
  };
  const take = document.getElementById("take");
  if (take)
    take.onsubmit = (e) => {
      e.preventDefault();
      busy($("#take-go") as HTMLButtonElement, "Check your wallet…", async () => {
        const n = Number(($("#take-amt") as HTMLInputElement).value);
        if (!(n > 0)) throw new Error(`Enter how much ${COIN} to take out.`);
        if (value != null && toStroops(n) > BigInt(value)) throw new Error(`Your vault holds ${xlm(BigInt(value))}. To take it all, use Withdraw everything.`);
        const res = await submit(vaultId!, "withdraw", [h.i128(toStroops(n))]);
        toast(`Done. If the pool was short of cash, you got what it had. ${txLink(res.hash)}`);
        refresh();
      });
    };
  $("#withdraw").onclick = (e) =>
    busy(e.currentTarget as HTMLButtonElement, "Check your wallet…", async () => {
      // new vaults: exit_now takes the free cash now and lets watchers finish the rest (no tip)
      const res = 'exit_start' in info
        ? await submit(vaultId!, 'exit_now', [])
        : await submit(vaultId!, 'withdraw', [h.i128(h.I128_MAX)]);
      toast(`Done: your ${COIN} is coming back to your wallet. ${"exit_start" in info ? "If the pool is short of cash, watchers send the rest as it frees up." : "If the pool was short of cash, some is still in it: withdraw again later."} ${txLink(res.hash)}`);
      refresh();
    });
  alarmPopup(events);
}

type WatcherWork = VEvent & { vault: string; coin: string };
type VEvent = { kind: string; ledger: number; tx: string; d: any };
const contractEvents = (id: string) => cached(`rawevents:${id}`, 15_000, () => scanEvents(id));
async function scanEvents(id: string) {
  const start = Math.max(A.deployed_ledger ?? 1, (await nowLedger()) - 110_000);
  const evs = await h.eventsSince(net, start, [{ type: "contract", contractIds: [id] }]);
  return evs.map((e) => ({ topic: e.topic.map((x) => scValToNative(x)) as any[], ledger: e.ledger, tx: e.txHash, value: scValToNative(e.value) })).reverse();
}
const vaultEvents = (id: string): Promise<VEvent[]> =>
  cached(`events:${id}`, 20_000, async () => (await contractEvents(id)).filter((e) => e.topic[0] === "hatch").map((e) => ({ kind: e.topic[1], ledger: e.ledger, tx: e.tx, d: e.value })));

function eventLine(e: VEvent) {
  const when = `<span class="small muted">${blockLink(e.ledger)} · ${txLink(e.tx, "on the explorer")}</span>`;
  switch (e.kind) {
    case "deposited":
      return `<li><b>Added ${xlm(e.d.amount)}</b> to ${esc(poolName(e.d.pool))}.<br />${when}</li>`;
    case "moved":
      return `<li class="good"><b>Moved to ${esc(poolName(e.d.to))}</b> from ${esc(poolName(e.d.from))}, +${pct(Number(e.d.gain_bps))} a year. ${xlm(e.d.amount)} moved by watcher ${accountLink(e.d.keeper)}.<br />${when}</li>`;
    case "exited":
      return `<li class="bad"><b>Got you out of ${esc(poolName(e.d.pool))}:</b> ${xlm(e.d.amount)} back in your wallet${Number(e.d.remaining) > 0 ? `, ${xlm(e.d.remaining)} still in the pool (watchers finish when it has cash)` : ""}. Why: ${esc(REASONS[e.d.reason] ?? "a rule fired")}.<br />${when}</li>`;
    case "withdrawn":
      return `<li><b>You took out ${xlm(e.d.amount)}</b>.<br />${when}</li>`;
    default:
      return "";
  }
}

function alarmPopup(events: VEvent[]) {
  const ex = events.find((e) => e.kind === "exited" && Number(e.d.reason) !== 7);
  if (!ex) return;
  const key = `hatch-seen-${ex.tx}`;
  if (localStorage.getItem(key)) return;
  localStorage.setItem(key, "1");
  openModal(`
    <span class="pill red">Exit</span>
    <h3 id="modal-title">We got you out.</h3>
    <p><b>${xlm(ex.d.amount)}</b> is back in your wallet from ${esc(poolName(ex.d.pool))}.</p>
    <p>Why: ${esc(REASONS[ex.d.reason] ?? "a rule fired")}.${ex.d.reason === 5 ? " Your vault checked the proof before moving anything." : ""}</p>
    ${Number(ex.d.remaining) > 0 ? `<p class="small">${xlm(ex.d.remaining)} is still in the pool because it had no more cash. Watchers finish the exit as soon as cash comes back.</p>` : ""}
    <p class="small">${txLink(ex.tx, "See it on the explorer")}</p>
    <div class="row"><button data-close>OK</button></div>`);
}

// ---------- pools ----------

const skeletonCards = (n: number) => `<div class="grid g2" style="margin-top:16px" aria-busy="true" aria-label="Loading">${'<div class="card sk-card"><span class="sk w40"></span><span class="sk w80"></span><span class="sk w60"></span></div>'.repeat(n)}</div>`;
const skeletonRows = (cols: number, rows: number) =>
  `<tbody aria-busy="true">${`<tr>${'<td><span class="sk w80"></span><span class="sk w40"></span></td>'.repeat(cols)}</tr>`.repeat(rows)}</tbody>`;

const POOL_HEAD = `<thead><tr><th>Pool</th><th>Rate a year</th><th>${COIN} supplied</th><th>Lent out</th><th>Last checked</th><th>Status</th><th>Latest review</th><th>Risk</th></tr></thead>`;

const pendingWords = (ws: WatcherStatus) =>
  ws.pendingModel ? ` A new model, ${contractLink(A.zk, `${ws.pendingModel.hash.slice(0, 8)}…`)}, was proposed and can go live from block ${ws.pendingModel.liveAt.toLocaleString("en-US")}.` : "";

function watcherCard(ws: WatcherStatus | null, work: WatcherWork[]) {
  if (!ws) return "";
  const activeCount = ws.pokes.filter((p) => p.ledger !== null).length;
  heroPill(ws);
  const workHtml = work.length
    ? `<ul class="timeline" style="margin-top:10px">${work
        .map((e) => {
          const who = `vault ${contractLink(e.vault)}`;
          const when = `<span class="small muted">${blockLink(e.ledger)} · ${txLink(e.tx, "on the explorer")}</span>`;
          if (e.kind === "moved") {
            return `<li class="good"><b>Moved ${xlm(e.d.amount, e.coin)}</b> from ${esc(poolName(e.d.from))} → ${esc(poolName(e.d.to))} (+${pct(Number(e.d.gain_bps))} a year) on ${who} by ${accountLink(e.d.keeper)}.<br />${when}</li>`;
          }
          return `<li class="bad"><b>Exited ${xlm(e.d.amount, e.coin)}</b> from ${esc(poolName(e.d.pool))} on ${who} (${esc(REASONS[e.d.reason] ?? "rule fired")}).<br />${when}</li>`;
        })
        .join("")}</ul>`
    : `<p class="small muted" style="margin:0">No moves or exits triggered across the ${ws.vaultCount} vault${ws.vaultCount === 1 ? "" : "s"} in the last 7 days. Pools are still being recorded on-chain every minute (${contractLink(A.memory, "memory log")} · ${contractLink(A.factory, "factory")}).</p>`;
  return `<div class="card stack" id="watcher-status" style="margin-top:18px">
    <div class="row between">
      <div class="row"><span class="pill ${watcherStatePill(ws.state)}"><span class="wdot ${ws.state}" aria-hidden="true"></span>${watcherStateLabel(ws.state)}</span>
        <span class="small muted">${
          ws.newest?.ledger
            ? `Last pool snapshot ${agoSpan(ws.newest.ledger, ws.nowLedger)} (${blockLink(ws.newest.ledger)})`
            : "No snapshots recorded yet"
        } · <b>${activeCount}/${POOLS.length}</b> pools recorded · <b>${ws.vaultCount}</b> vault${ws.vaultCount === 1 ? "" : "s"} listed (empty ones need no watching)</span></div>
      <a class="small" href="#/watchers">Run your own →</a>
    </div>
    <div class="tiers">
      <div class="tier"><div class="tier-title"><span>Public rules</span><span class="pill ${watcherStatePill(ws.state)}">${ws.state === "live" ? "Active" : ws.state === "quiet" ? "Quiet" : "Stale"}</span></div><p class="small muted" style="margin:0">Reads on-chain pool state &amp; records snapshots in ${contractLink(A.memory)} about every minute while a watcher runs.</p></div>
      <div class="tier"><div class="tier-title"><span>AI alarm</span><span class="pill ${ws.modelHash ? "indigo" : ""}">${ws.modelHash ? "On-chain" : "None"}</span></div><p class="small muted" style="margin:0">${ws.modelHash ? `Model <code>${ws.modelHash.slice(0, 10)}…</code> active in ${contractLink(A.zk)}. Proving runs off-chain and is verified on-chain when an alarm fires.` : "No model active yet."}${pendingWords(ws)}</p></div>
      <div class="tier"><div class="tier-title"><span>AI reviewer</span><span class="pill ${ws.reviewedCount > 0 ? "green" : "amber"}">${ws.reviewedCount > 0 ? `${ws.reviewedCount}/${POOLS.length} signed` : "Paused"}</span></div><p class="small muted" style="margin:0">${ws.reviewedCount > 0 ? `Signed verdicts on ${ws.reviewedCount} of ${POOLS.length} pools in ${contractLink(A.review)}.` : `0/${POOLS.length} pools signed in ${contractLink(A.review)}. Not running yet.`}</p></div>
    </div>
    <div><div class="micro" style="margin-bottom:6px">Recent watcher work</div>${workHtml}</div>
  </div>`;
}

async function pools(el: HTMLElement) {
  if (!isDeployed) {
    el.innerHTML = `<div class="micro">Pools · ${NET_LABEL}</div><h2>Mainnet pools are not live yet</h2>${mainnetNotDeployedCard()}`;
    return;
  }
  const intro = `<div class="micro">Pools</div><h2>The pools, live from ${NET_LOWER}</h2>
    <p class="muted">Live from the chain. "Rate a year" is how much one share of the pool really grew, measured by Hatch's pool log ${contractLink(A.memory)} ${tip("Contracts can't read the past, so anyone may ask the pool log to record a pool's state. Vaults compare those records to decide moves and exits.")}, shown as a yearly rate.</p>`;
  el.innerHTML = `${intro}<div class="table-wrap" style="margin-top:16px"><table class="cards-sm">${POOL_HEAD}${skeletonRows(8, POOLS.length || 3)}</table></div>`;
  const [views, ws, flags] = await Promise.all([allPools(), safe(watcherStatus()), safe(reviewFlags()).then((x) => x ?? [])]);
  const work = ws ? await recentWatcherWork(ws.vaultIds).catch(() => []) : [];
  const overlays: Record<string, ChartOverlay> = {};
  for (const id of POOLS) {
    overlays[id] = { lastPokeLedger: ws?.pokes.find((x) => x.pool === id)?.ledger ?? null, markers: buildMarkers(id, work, flags) };
  }
  const charts = await rateCharts(POOLS, overlays).catch(() => "");
  const fetchedAt = Date.now();
  const target = me ? "#/dashboard" : "#/setup";
  el.innerHTML = `${intro}
    ${watcherCard(ws, work)}
    ${charts ? `<div class="micro" style="margin-top:20px">Rate paid, hour by hour${tip("Each point is the yearly rate one share really earned over the hour before it, from the memory contract's hourly records. Overlaid ticks and markers show real on-chain bot checks, moves, exits, and review flags.")}</div>${charts}` : ""}
    <div class="table-wrap" style="margin-top:16px"><table class="cards-sm">${POOL_HEAD}
      <tbody>${views
        .map((p) => {
          const [s, c] = statusWords(p.status);
          const pk = ws?.pokes.find((x) => x.pool === p.id);
          const checked = pk?.ledger ? `${agoSpan(pk.ledger, ws!.nowLedger, fetchedAt)}<div class="small muted">${blockLink(pk.ledger)}</div>` : `<span class="muted">—</span>`;
          return `<tr>
          <td class="lead"><b>${esc(poolName(p.id))}</b><br />${contractLink(p.id)}<div class="small muted">${esc(POOL_ABOUT[p.id] ?? "")}</div>
            <a class="btn ghost small nowrap" style="margin-top:8px" href="${target}?pool=${p.id}">${me && vaultId ? "Approve in vault" : "Use in setup"} →</a></td>
          <td data-label="Rate a year">${earnedCell(p)}</td>
          <td data-label="${COIN} supplied">${num(p.supplied, 0)}</td>
          <td data-label="Lent out">${pct(p.util, 0)}</td>
          <td data-label="Last checked" class="small" data-pool-checked="${p.id}">${checked}</td>
          <td data-label="Status"><span class="pill ${c}">${s}</span></td>
          <td data-label="Latest review">${reviewBadge(p)}${p.review ? `<div class="small muted">${esc(p.review.note)}</div>` : ""}</td>
          <td data-label="Risk">${riskLabel(p)}</td></tr>`;
        })
        .join("")}</tbody></table></div>
    <div class="grid g2" style="margin-top:20px">
      <details class="card tech"><summary>${isMainnet ? "About these pools" : "Why are there two Hatch pools on testnet?"}</summary>
        <p class="small muted" style="margin-top:10px">${
          isMainnet
            ? "These are real Blend V2 lending pools on Stellar Mainnet. Your vault checks each pool's code hash, status, price moves, and share value on-chain before any move or exit."
            : "Blend has only one public pool on testnet. To show moving between two pools, Hatch deployed a second copy of Blend's exact code with two test pools (Harbor and Meadow) and test tokens. Blend's own pool is on the list too."
        }</p>
      </details>
    </div>`;
  wireCharts(el);
}

// ---------- fire drills ----------

type Drill = {
  kind: "price" | "freeze" | "shield" | "ai";
  at: string;
  deposited: string;
  attack: { tx: string; ledger: number };
  exit: { tx: string; ledger: number; keeper: string; amount: string; reason: number } | null;
};
const DRILL_WORDS = { price: "Fake price: XLM 100× on Storm's price feed", freeze: "Pool frozen by its admin", shield: "Fake price, money held in Blend by a shielded smart wallet", ai: "A copy of the YieldBlox attack, with only the AI alarm to catch it" };

/** Real crashes Hatch stages on Storm, its drill-only test pool. Newest first. */
function drillsHtml() {
  const ds = (isMainnet ? [] : (drillLog as Drill[])).slice().reverse();
  if (!ds.length) return "";
  const caught = ds.filter((d) => d.exit).length;
  return `
    <div style="margin-top:32px">
      <div class="micro">Fire drills on testnet</div>
      <p class="muted" style="max-width:680px">Every so often Hatch crashes Storm for real: a test pool that exists only for drills, so no one else's money is in it. A drill vault holds test XLM there with the public rules on. Shield drills use a smart wallet that keeps its test XLM in Storm directly, with no Hatch vault, only a Hatch shield rule. AI drills fake a collateral price and borrow against it, with the vault's public price limit set out of reach, so only a proven AI alarm can get the money out. The watcher isn't told about the drill: it has to notice the crash and send the exit, and the vault or the wallet checks the reason itself. Caught <b>${caught} of ${ds.length}</b>.</p>
      <ul class="timeline" style="margin-top:12px">${ds
        .map((d) => {
          const when = new Date(d.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
          const crash = `crash ${txLink(d.attack.tx, `block ${d.attack.ledger.toLocaleString("en-US")}`)}`;
          if (!d.exit) return `<li class="bad"><b>${DRILL_WORDS[d.kind]}: missed.</b> No watcher got the vault out within 10 minutes.<br /><span class="small muted">${when} · ${crash}</span></li>`;
          const blocks = d.exit.ledger - d.attack.ledger;
          return `<li class="good"><b>${DRILL_WORDS[d.kind]}: out in ${blocks} block${blocks === 1 ? "" : "s"} (about ${Math.max(5, blocks * 5)} s).</b> ${xlmPlain(BigInt(d.exit.amount))} of ${xlmPlain(BigInt(d.deposited))} back ${d.kind === "shield" ? "in the wallet, because the price jumped and the shield was armed" : `to the owner, because ${esc(REASONS[d.exit.reason] ?? "a rule fired")}`}.<br /><span class="small muted">${when} · ${crash} · exit ${txLink(d.exit.tx, `block ${d.exit.ledger.toLocaleString("en-US")}`)} sent by watcher ${accountLink(d.exit.keeper)}</span></li>`;
        })
        .join("")}</ul>
    </div>`;
}

// ---------- track record ----------

const FEATURE_WORDS: ((v: number) => string)[] = [
  (v) => `${num(v, 0)} block${v === 1 ? "" : "s"} since the last snapshot`,
  (v) => `${signed(v / 100)}% biggest price move`,
  (v) => `${signed(v / 100)}% deposit surge in another asset`,
  (v) => `${signed(v / 100)}% more XLM borrowed`,
  (v) => `${num(v / 100, 1)}% of the pool's XLM lent out`,
  (v) => `${signed(v / 100)} points more lent out`,
  (v) => `${signed(v / 100)}% pool cash`,
  (v) => (v === 0 ? "share value unchanged" : `${signed(v / 1e7, 3)}% share value`),
];
const plainLabel = (s: string) =>
  commas(s)
    .replace(/^Bob arms Hatch\. Alice doesn't\./, "Replay starts. One vault has the raw price alarm, one has no protection.")
    .replace(/Keeper pulls Bob out/, "A watcher pulls that vault out");

function record(el: HTMLElement) {
  const ap: any = autopilotReplay;
  const steps = ybSteps;
  const first = steps[0].ledger;
  const last = Math.max(steps[steps.length - 1].ledger, ap.people.reduce((m: number, p: any) => Math.max(m, p.exit_ledger ?? 0), 0));
  const at = (l: number) => `${((l - first) / (last - first)) * 100}%`;
  const fakePrice = steps.find((s) => s.price_raw && s.price_raw > 2 * steps[0].price_raw)!.ledger as number;
  const bobOut = steps.find((s) => s.kind === "hatch")?.ledger as number;
  const drain = ap.alarm.ledger as number;
  const late = ybCarol.exit_ledger - ybFirstBorrow;
  const m: any = modelReport;
  const lane = (who: string, out: number | null, note: string) => `
    <div class="lane"><div><b>${who}</b><div class="small muted">${note}</div></div>
      <div class="ticks" role="img" aria-label="${esc(who)}: ${out ? `out at block ${out.toLocaleString("en-US")}` : "never out"}">
        ${steps.filter((s) => s.kind === "borrow").map((s) => `<span class="tick attack" style="left:${at(s.ledger)}" title="attacker borrows, block ${s.ledger.toLocaleString("en-US")}"></span>`).join("")}
        ${out ? `<span class="tick out" style="left:${at(out)}" title="out at block ${out.toLocaleString("en-US")}"></span>` : ""}
      </div></div>`;
  const moments: [string, string, number, string][] = [
    ["bad", "Fake price published", fakePrice, "USTRY jumps from about $1.06 to $106.74 on the price feed"],
    ["good", "Raw price alarm exit", bobOut, "same block, on the raw price feed"],
    ["good", "Public rule exit", ybDana.exit_ledger, `${ybFirstBorrow - ybDana.exit_ledger} blocks before the first borrow`],
    ["bad", "Borrow drain", ybFirstBorrow, `first borrow; the big XLM drain at block ${drain.toLocaleString("en-US")}`],
    ["warn", "AI alarm exit", ybCarol.exit_ledger, `${late} blocks late`],
  ];
  el.innerHTML = `
    <div class="micro">Real attack replay</div>
    <h2>Would Hatch have saved people?</h2>
    <p class="muted" style="max-width:720px">On Feb 22, 2026 an attacker fooled a Blend pool with a fake price and drained about $10.97M (the YieldBlox hack). We replayed that exact day on the real code — here's who got out in time.</p>
    <div class="grid g3" style="margin-top:18px">
      <div class="card"><div class="micro">Simple safety rules</div><div class="big" style="margin:8px 0">${ybFirstBorrow - ybDana.exit_ledger} blocks early</div><p class="small muted">Saw the fake price and got out at ${blockLink(ybDana.exit_ledger, true)} — before the attacker borrowed a cent.</p></div>
      <div class="card"><div class="micro">AI alarm alone</div><div class="big" style="margin:8px 0">${late} blocks late</div><p class="small muted">Missed the fake price by 3%, then fired on the big drain. Still got 100% of ${num(ybCarol.received, 0)} XLM back (cash was left).</p></div>
      <div class="card"><div class="micro">False alarms</div><div class="big" style="margin:8px 0">${m.test_false_alarms} of ${m.test_normal.toLocaleString("en-US")}</div><p class="small muted">Real normal moments tested. Caught ${pct((m.test_attacks_caught / m.test_attack) * 10000, 0)} of simulated attacks.</p></div>
    </div>
    <div class="card stack" style="margin-top:16px">
      <div class="row between"><div class="micro">Who got out in time? (blocks ${first.toLocaleString("en-US")}–${last.toLocaleString("en-US")})</div>
        <div class="row small"><span class="pill red">▮ attacker borrows</span><span class="pill green">▮ exited safely</span></div></div>
      ${lane("Raw price alarm", bobOut, "reads the price feed directly · an earlier Hatch design, not in this app")}
      ${lane("Public rules", ybDana.exit_ledger, `AI alarm off · put in ${num(ybDana.deposited, 2)} XLM, got ${num(ybDana.received, 2)} back`)}
      ${lane("AI alarm only", ybCarol.exit_ledger, `public rules off (replay only) · put in ${num(ybCarol.deposited, 0)} XLM, got ${num(ybCarol.received, 0)} back`)}
      ${lane("No protection", null, "stayed in the pool")}
    </div>
    <details class="card tech" style="margin-top:16px"><summary>Show the technical proof, key moments &amp; block-by-block replay</summary>
      <div class="stack" style="margin-top:16px">
        <ol class="moments" aria-label="Key moments, in order">${moments
          .map(([c, t, l, note]) => `<li class="${c}"><span class="dot" aria-hidden="true"></span><b>${t}</b><span class="small">${blockLink(l, true)}</span><span class="small muted">${note}</span></li>`)
          .join("")}</ol>
        <p class="small muted">The raw price alarm reads the price feed (it switched at block ${fakePrice.toLocaleString("en-US")}). Hatch's public rule reads the price the pool itself uses (it switched at block ${ybDana.exit_ledger.toLocaleString("en-US")}), still before any borrow.</p>
        <p class="small muted">${CONTAGION}</p>
        <p class="small muted">Why was cash left for the AI-only vault? Even after the attacker's 61M XLM borrow, about 40% of the pool's XLM was still in cash, so it got everything back though it was 37 blocks late. In a drain that takes all the cash, late is too late. The replay ran with no watcher fee; with the usual 0.1 XLM fee the public-rules vault gets back 99.8%.</p>
        <div class="grid g2">
          <div class="soft stack">
            <div class="micro">What we learned</div>
            <p class="small" style="margin:0">The AI watcher was trained on 7 days of real Blend history plus made-up attacks, with YieldBlox kept out. It still scores the fake-price block at 97% of its alarm bar — which is why we keep the simple rules always on and stack the AI alarm on top.</p>
            <div class="micro" style="margin-top:8px">What the AI saw at block ${ap.alarm.ledger.toLocaleString("en-US")}</div>
            <ul class="facts">${ap.alarm.features.map((v: number, i: number) => `<li>${esc(FEATURE_WORDS[i]?.(Number(v)) ?? String(v))}</li>`).join("")}</ul>
          </div>
          <div class="soft stack">
            <div class="micro">Technical proof details</div>
            <p class="small" style="margin:0"><b>History:</b> blocks ${ap.alarm.from.toLocaleString("en-US")}–${ap.alarm.to.toLocaleString("en-US")}<br />
              <b>Model hash:</b> <code>${esc(ap.model_hash)}</code><br />
              <b>Raw inputs:</b> ${ap.feature_names.map((n: string, i: number) => `${esc(n)}: <code>${esc(ap.alarm.features[i])}</code>`).join(" · ")}<br />
              <b>Cost:</b> ${num(ap.alarm.cpu / 1e6, 0)}M of 400M instructions<br />
              <b>Replayed pool:</b> <a href="${MAINNET}/contract/${ap.pool}" target="_blank" rel="noreferrer" class="mono">${short(ap.pool)}</a>${isDeployed ? ` · <b>Verifier:</b> ${contractLink(A.zk)}` : ""}</p>
            <div class="micro" style="margin-top:8px">Run it yourself</div>
            ${copyBox("cargo test --release yieldblox -- --nocapture")}
          </div>
        </div>
        <details class="tech"><summary>Every transaction, block by block</summary>
          <ul class="timeline" style="margin-top:12px">${steps
            .map((s) => `<li class="${s.kind === "hatch" ? "good" : s.kind === "borrow" ? "bad" : ""}"><b>${esc(plainLabel(s.label))}</b><br /><span class="small muted">${blockLink(s.ledger, true)}${s.price_raw ? ` · Reflector $${num(s.price_raw, 2)}` : ""}${s.price_pool ? ` · pool $${num(s.price_pool, 2)}` : ""}</span></li>`)
            .join("")}
            <li class="good"><b>Public-rules vault exits: ${num(ybDana.received, 2)} XLM back.</b><br /><span class="small muted">${blockLink(ybDana.exit_ledger, true)}</span></li>
            <li class="good"><b>AI-alarm-only vault exits: ${num(ybCarol.received, 2)} XLM back.</b><br /><span class="small muted">${blockLink(ybCarol.exit_ledger, true)}</span></li>
          </ul>
        </details>
      </div>
    </details>${drillsHtml()}`;
}

// ---------- reviews ----------

let reviewFilter = "";
async function reviews(el: HTMLElement) {
  if (!isDeployed) {
    el.innerHTML = `<div class="micro">Reviews · ${NET_LABEL}</div><h2>Signed AI reviews</h2><div class="card"><p class="small muted" style="margin:0">Signed on-chain reviews will appear here once Hatch contracts are deployed on Stellar Mainnet.</p></div>`;
    return;
  }
  if (!el.innerHTML) el.innerHTML = `<div class="micro">Reviews</div><h2>Signed AI reviews</h2>${skeletonCards(1)}`;
  const all = await cached("reviews", 30_000, async () =>
    (await contractEvents(A.review)).filter((e) => e.topic[1] === "review").map((e) => ({ pool: e.topic[2], ledger: e.ledger, tx: e.tx, ...e.value })),
  ).catch(() => null);
  const filter = reviewFilter;
  const shown = (all ?? []).filter((r) => !filter || r.pool === filter);
  const live = !!all?.length;
  el.innerHTML = `
    <div class="micro">Reviews</div><h2>Signed AI reviews</h2>
    <p class="muted">${
      live
        ? "An AI reviewer reads each pool's public facts every hour and gives a verdict. It signs when a verdict changes and once a day otherwise,"
        : `<span class="pill amber">Paused on ${NET_LOWER}</span> The hourly AI reviewer is paused on ${NET_LOWER}: no verdicts signed in the last 7 days. When it runs, it reads each pool's public facts every hour and signs a verdict on-chain,`
    } with a fingerprint of the exact facts it read. A verdict can stop vaults moving <i>into</i> a pool, or warn users. It can never move money or trigger an exit. The public rules and the AI watcher keep running without it.</p>
    <div class="row" style="margin:16px 0"><label for="pf" class="small"><b>Pool</b></label>
      <select id="pf" style="width:auto"><option value="">All pools</option>${POOLS.map((p) => `<option value="${p}" ${filter === p ? "selected" : ""}>${esc(poolName(p))}</option>`).join("")}</select>
      <span class="small muted">Contract ${contractLink(A.review)}</span></div>
    ${
      shown.length
        ? `<div class="table-wrap"><table class="cards-sm"><thead><tr><th>When</th><th>Pool</th><th>Verdict</th><th>Note</th><th>Facts fingerprint</th></tr></thead><tbody>${shown
            .map((r) => `<tr><td class="lead">${blockLink(r.ledger)}<br />${txLink(r.tx, "signed")}</td><td data-label="Pool">${esc(poolName(r.pool))}</td><td data-label="Verdict"><span class="pill ${VERDICT_PILL[r.verdict] ?? ""}">${VERDICTS[r.verdict] ?? r.verdict}</span></td><td data-label="Note" class="small">${esc(r.note)}</td><td data-label="Fingerprint"><code>${Buffer.from(r.inputs).toString("hex").slice(0, 16)}…</code></td></tr>`)
            .join("")}</tbody></table></div>`
        : `<div class="card"><p style="margin:0 0 6px"><b>No reviews signed in the last 7 days${filter ? " for this pool" : ""}.</b></p><p class="small muted" style="margin:0">${all === null ? `We couldn't read the review log just now: the ${NET_LOWER} RPC may be busy.` : `The reviewer is optional — it needs an AI key on the watcher server. Your safety rules and the AI alarm still work without it.`}</p></div>`
    }`;
  $("#pf").onchange = (e) => {
    const v = (e.target as HTMLSelectElement).value;
    reviewFilter = v;
    reviews(el);
  };
}

// ---------- live watcher heartbeat ticker ----------

// Tick relative ages every second so users can see the watcher status is live.
setInterval(() => {
  if (document.hidden) return;
  document.querySelectorAll<HTMLElement>("[data-ago-base]").forEach((el) => {
    const base = Number(el.dataset.agoBase);
    const at = Number(el.dataset.agoAt);
    if (!Number.isFinite(base) || !Number.isFinite(at)) return;
    el.textContent = formatSecAgo(base + Math.max(0, Math.floor((Date.now() - at) / 1000)));
  });
}, 1_000);

// Quietly refresh on-chain watcher pokes every 20s (updates in place, never resets forms).
setInterval(async () => {
  if (document.hidden || !isDeployed) return;
  if (!document.querySelector("[data-pool-checked], #dash-watcher, #hero-watcher")) return;
  delete cache["watcher:status"];
  delete cache["ledger"];
  const ws = await safe(watcherStatus());
  if (!ws) return;
  const fetchedAt = Date.now();
  heroPill(ws, fetchedAt);
  const dash = document.getElementById("dash-watcher");
  if (dash && ws.newest?.ledger) {
    const activePoolCell = document.querySelector<HTMLElement>("#dash-watcher");
    if (activePoolCell) {
      activePoolCell.innerHTML = `<span class="wdot ${ws.state}" aria-hidden="true"></span><span><b>${watcherStateLabel(ws.state)}</b> · last check ${agoSpan(ws.newest.ledger, ws.nowLedger, fetchedAt)} (${blockLink(ws.newest.ledger)}) · ${ws.vaultCount} vault${ws.vaultCount === 1 ? "" : "s"} listed (empty ones need no watching) · <span class="nowrap">auto-updates</span></span>`;
    }
  }
  document.querySelectorAll<HTMLElement>("[data-pool-checked]").forEach((td) => {
    const pk = ws.pokes.find((p) => p.pool === td.dataset.poolChecked);
    if (pk?.ledger) td.innerHTML = `${agoSpan(pk.ledger, ws.nowLedger, fetchedAt)}<div class="small muted">${blockLink(pk.ledger)}</div>`;
  });
}, 20_000);

// ---------- start ----------

$("#foot-links").innerHTML = `Not audited${isMainnet ? "" : " · test money only"} · ${REPO_URL ? `${repoLink("Source on GitHub ↗")} · ` : ""}${
  isDeployed
    ? `Contracts (${NET_LABEL}): factory ${contractLink(A.factory)} · memory ${contractLink(A.memory)} · proof checker ${contractLink(A.zk)} · reviews ${contractLink(A.review)}`
    : `${NET_LABEL} contracts: not deployed yet`
}`;
main().innerHTML = skeletonCards(2);
StellarWalletsKit.getAddress()
  .then(async ({ address }) => {
    me = address;
    await lookUpVault();
  })
  .catch(() => {}) // no saved wallet: stay signed out
  .finally(route);
