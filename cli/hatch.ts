#!/usr/bin/env node
// hatch: protect your Stellar DeFi deposits from the terminal.
// Run `node cli/hatch.ts help` (or `npm run hatch -- help`).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";
import { blend, comet, type ExitPlugin, type Position } from "../sdk/plugins.ts";
import { alarmWords, storedWords, sentence } from "../sdk/words.ts";

const root = new URL("../", import.meta.url);
const dep = JSON.parse(readFileSync(process.env.HATCH_DEPLOYMENTS ?? new URL("deployments.testnet.json", root), "utf8"));
const net: h.Net = { ...h.TESTNET, hatch: dep.hatch_evac };
const SYMBOLS: Record<string, string> = {
  [dep.xlm]: "XLM",
  [dep.usdc]: "USDC",
  CAZAQB3D7KSLSNOSQKYD2V4JP5V2Y3B4RDJZRLBFCCIXDCTE3WHSY3UE: "wETH",
  CAP5AMC2OHNVREO66DFIN6DHJMPOBAJ2KCDDIMFBR7WWJH5RZBFM3UEI: "wBTC",
};
const sym = (a: string) => SYMBOLS[a] ?? a.slice(0, 4) + "…" + a.slice(-4);
const plugins: ExitPlugin[] = [blend([{ id: dep.blend_pool, name: "Blend pool" }], SYMBOLS), comet(dep.comet_pools ?? [])];
const LEDGERS_PER_DAY = 17_280;
const EXPLORER = "https://stellar.expert/explorer/testnet/tx/";

// ---------- output ----------

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: number) => (s: string | number) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const [bold, dim, green, red, orange] = [c(1), c(2), c(32), c(31), c(33)];
const tok = (n: bigint) => (Number(n) / 1e7).toLocaleString("en-US", { maximumFractionDigits: 4 });
const short = (a: string) => a.slice(0, 5) + "…" + a.slice(-4);

// ---------- args and identity ----------

const argv = process.argv.slice(2);
const cmd = argv[0] ?? "help";
const flag = (name: string) => {
  const i = argv.indexOf("--" + name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name: string) => argv.includes("--" + name);
const positional = argv.slice(1).filter((x, i, all) => !x.startsWith("--") && !all[i - 1]?.startsWith("--"));

/** The signing key: a Stellar CLI identity (--as name) or HATCH_SECRET. Never taken as a plain argument. */
function signer(): Keypair {
  const name = flag("as");
  const secret = name ? execFileSync("stellar", ["keys", "show", name]).toString().trim() : process.env.HATCH_SECRET;
  if (!secret) fail("Say who you are: --as <stellar CLI identity>, or set HATCH_SECRET.");
  return Keypair.fromSecret(secret!);
}
/** Whose deposits to read: a G… address, or the signer. */
const who = () => positional.find((p) => /^G[A-Z2-7]{55}$/.test(p)) ?? signer().publicKey();

function fail(msg: string): never {
  console.error(red("✗ ") + msg);
  process.exit(1);
}
function plain(e: any): string {
  const m = String(e?.message ?? e);
  if (/Error\(Contract, #6\)/.test(m)) return "None of the warning signs is true, so nothing happened.";
  if (/Error\(Contract, #7\)/.test(m)) return "The pool would pay less than expected, so the withdrawal cancelled itself. Nothing moved.";
  if (/Account not found|404/.test(m)) return "That account doesn't exist on the network yet. Fund it first.";
  return m;
}

async function run(kp: Keypair, contract: string, method: string, args: xdr.ScVal[], auth?: xdr.SorobanAuthorizationEntry[]) {
  const { tx } = await h.prepare(net, kp.publicKey(), contract, method, args, auth);
  tx.sign(kp);
  return h.send(net, tx);
}

// ---------- data ----------

async function positions(user: string) {
  const out: (Position & { p: ExitPlugin })[] = [];
  for (const p of plugins) for (const pos of await p.findPositions(net, user)) out.push({ ...pos, p });
  return out;
}

async function orders(user: string) {
  const latest = (await h.server(net).getLatestLedger()).sequence;
  const r: any = await h.server(net).getEvents({
    startLedger: Math.max(dep.deployed_ledger ?? 1, latest - 120_000),
    filters: [{ type: "contract", contractIds: [dep.hatch_evac] }],
    limit: 1000,
  });
  const ids: string[] = [];
  const fired = new Map<string, string>();
  for (const ev of r.events) {
    const t = ev.topic.map((x: any) => scValToNative(x));
    const id = Buffer.from(t[2]).toString("hex");
    if (t[1] === "armed" && scValToNative(ev.value)?.owner === user) ids.push(id);
    if (t[1] === "fired") fired.set(id, ev.txHash);
  }
  const out = [];
  for (const id of ids) {
    const e = await h.getEntry(net, user, h.unhex(id));
    out.push({ id, e, states: e.state === 0 ? await h.check(net, user, h.unhex(id)) : [], fireTx: fired.get(id), left: Number(e.order.valid_until) - latest });
  }
  return out;
}

// ---------- commands ----------

const commands: Record<string, { help: string; run: () => Promise<void> }> = {
  status: {
    help: "status [G…] [--as name]       Your deposits and whether each one is protected",
    async run() {
      const user = who();
      console.log(bold(`Hatch · ${short(user)} · Stellar testnet\n`));
      const [pos, ord] = await Promise.all([positions(user), orders(user)]);
      console.log(bold("Deposits"));
      if (!pos.length) console.log(dim("  none found in supported pools"));
      for (const p of pos) {
        const guard = ord.filter((o) => o.e.state === 0 && o.left > 0 && o.e.order.target === p.pool);
        console.log(`  ${p.label.padEnd(28)} ${tok(p.amount).padStart(14)} ${sym(p.asset).padEnd(5)} ${guard.length ? green("● protected") : orange("○ not protected")}`);
      }
      console.log("\n" + bold("Protections"));
      if (!ord.length) console.log(dim("  none yet. Run: hatch protect --as <name>"));
      for (const o of ord) {
        const st = o.e.state === 1 ? green("✓ got you out") : o.e.state === 2 ? dim("stopped") : o.left <= 0 ? dim("expired") : green("● watching");
        console.log(`  ${dim(o.id.slice(0, 10))}  ${st}${o.e.state === 0 && o.left > 0 ? dim(`  ${Math.max(1, Math.round(o.left / LEDGERS_PER_DAY))} days left`) : ""}`);
        if (o.e.state === 1 && o.fireTx) console.log(`      ${EXPLORER}${o.fireTx}`);
        if (o.e.state === 0 && o.left > 0)
          (o.e.order.alarms as any[]).forEach((a, i) => console.log(`      ${o.states[i] ? red("TRUE ") : dim("quiet")}  ${sentence(storedWords(a, sym))}`));
      }
    },
  },

  protect: {
    help: "protect --as name [--days 30] [--reward 0.1]   Protect every unprotected deposit with the standard warning signs",
    async run() {
      const kp = signer();
      const user = kp.publicKey();
      const days = Math.min(179, Math.max(1, Number(flag("days") ?? 30)));
      const tip = BigInt(Math.round(Number(flag("reward") ?? 0.1) * 1e7));
      const ord = await orders(user);
      const pos = (await positions(user)).filter((p) => !ord.some((o) => o.e.state === 0 && o.left > 0 && o.e.order.target === p.pool));
      if (!pos.length) return console.log(green("✓ ") + "Every deposit is already protected (or there are none). See: hatch status");
      const latest = (await h.server(net).getLatestLedger()).sequence;
      for (const p of pos) {
        console.log(bold(`${p.label}: ${tok(p.amount)} ${sym(p.asset)}`));
        const chosen: h.Alarm[] = [];
        const seen = new Set<string>();
        for (const a0 of await p.p.alarmHints(net, user, p)) {
          if (a0.kind === "RegistryAlarm") continue; // opt-in only
          const a = { ...a0 } as any;
          if (a.kind === "CodeChanged") a.wasmHex = await h.wasmHash(net, a.contract);
          const line = sentence(alarmWords(a, sym));
          if (await h.alarmNow(net, user, a)) {
            console.log(`  ${orange("skip ")} ${line} ${dim("(already true: it would withdraw you at once)")}`);
            continue;
          }
          chosen.push(a);
          if (!seen.has(line)) console.log(`  ${green("watch")} ${line}`), seen.add(line);
        }
        if (!chosen.length) {
          console.log(orange("  No warning sign can be watched right now; skipped."));
          continue;
        }
        const exit = p.p.buildExit(p, user, 1);
        const order: h.Order = {
          owner: user,
          ...exit,
          alarms: chosen,
          anyOf: true,
          minOut: [{ token: p.asset, amount: (p.amount * 99n) / 100n }],
          tipToken: dep.xlm,
          tip,
          validUntil: latest + days * LEDGERS_PER_DAY,
        };
        const id = h.randomId();
        const entry = await h.signOrder(net, id, order, kp);
        const r = await run(kp, dep.hatch_evac, "arm", h.armArgs(id, order, entry));
        console.log(green("  ✓ protected") + dim(` for ${days} days · id ${h.hex(id).slice(0, 10)} · ${EXPLORER}${r.hash}`));
      }
    },
  },

  stop: {
    help: "stop <id> --as name            Stop a protection (the bot reward is refunded)",
    async run() {
      const kp = signer();
      const prefix = positional[0];
      if (!prefix) fail("Which one? Give the id shown by `hatch status`.");
      const match = (await orders(kp.publicKey())).filter((o) => o.id.startsWith(prefix) && o.e.state === 0);
      if (match.length !== 1) fail(match.length ? "That id matches more than one protection; give more of it." : "No active protection with that id.");
      const r = await run(kp, dep.hatch_evac, "cancel", [h.bytes(h.unhex(match[0].id))]);
      console.log(green("✓ ") + `Stopped. ${EXPLORER}${r.hash}`);
    },
  },

  exit: {
    help: "exit --as name [--yes]         Withdraw every deposit now, with the 99% safety check",
    async run() {
      const kp = signer();
      const user = kp.publicKey();
      const pos = await positions(user);
      if (!pos.length) return console.log("No deposits to withdraw.");
      if (!has("yes")) {
        pos.forEach((p) => console.log(`  ${p.label}: ${tok(p.amount)} ${sym(p.asset)}`));
        return console.log(orange("\nThis withdraws everything above. Run again with --yes to do it."));
      }
      const plan = await h.read(net, user, dep.hatch_registry, "plan", [h.sym(dep.registry_protocol)]).catch(() => null);
      for (const p of pos) {
        const pinned = plan?.contracts?.find((x: any) => x.contract === p.pool);
        const exit = p.p.buildExit(p, user, 1);
        const cond = h.struct({
          wasm_pin: pinned ? h.bytes(pinned.wasm) : xdr.ScVal.scvVoid(),
          min_in: h.vec([h.struct({ token: h.addr(p.asset), amount: h.i128((p.amount * 99n) / 100n) })]),
          max_out: h.vec([]),
        });
        try {
          const r = await run(kp, dep.hatch_guard, "execute", [h.addr(user), h.addr(exit.target), h.sym(exit.func), h.vec(exit.args), cond]);
          console.log(green("✓ ") + `${p.label}: ${tok(p.amount)} ${sym(p.asset)} back in your wallet. ${EXPLORER}${r.hash}`);
        } catch (e: any) {
          const m = String(e?.message);
          if (/Error\(Contract, #1\)/.test(m)) console.log(red("✗ ") + `${p.label}: the pool's code changed since it was verified. Cancelled; nothing moved.`);
          else if (/Error\(Contract, #2\)/.test(m)) console.log(red("✗ ") + `${p.label}: the pool would pay less than 99%. Cancelled; nothing moved.`);
          else throw e;
        }
      }
    },
  },

  watch: {
    help: "watch --as name                Run a watcher bot: pull out anyone whose warning sign comes true",
    async run() {
      const kp = signer();
      process.env.HATCH_KEEPER_SECRET = kp.secret();
      await import("../keeper/keeper.ts");
    },
  },

  record: {
    help: "record                         Replay of the real YieldBlox hack, with and without Hatch",
    async run() {
      const t = JSON.parse(readFileSync(new URL("backtest/yieldblox-trace.json", root), "utf8"));
      const first = t.steps[0];
      const hatch = t.steps.find((s: any) => s.kind === "hatch");
      const theft = t.steps.find((s: any) => s.kind === "borrow");
      const n = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: 0 });
      console.log(bold("YieldBlox pool hack · Stellar mainnet · Feb 22 2026 · $10.97M taken with a faked price\n"));
      console.log("Pool rebuilt as it was at ledger 61,340,287, then every real transaction replayed in order.\n");
      let prev = first.price_raw;
      for (const s of t.steps) {
        let line = "";
        if (s.kind === "start") line = `Bob (${n(s.bob_in_pool)} XLM) protects his deposit with Hatch. Alice (${n(s.alice_in_pool)} XLM) doesn't.`;
        else if (s.kind === "price" && s.price_raw !== prev) line = `Price feed: USTRY jumps from $${prev.toFixed(2)} to $${s.price_raw.toFixed(2)} (×${Math.round(s.price_raw / prev)}).`;
        else if (s.kind === "hatch") line = green(`Hatch pulls Bob out: ${n(s.bob_wallet)} XLM back in his wallet.`);
        else if (s.kind === "borrow") line = red(s.label.replace(/^Attacker/, "The attacker").replace(/(\d{4,})/g, (x: string) => n(Number(x))) + ", never to repay it.");
        prev = s.price_raw ?? prev;
        if (line) console.log(`  ${dim("ledger " + s.ledger)}  ${line}`);
      }
      console.log(`  ${dim("hours later   ")}  ${red("Bad loans written off: XLM depositors who stayed lose 52.48% (reported).")}`);
      console.log(`\n${bold("Bob")}   ${green(`kept 100%: ${n(hatch.bob_wallet)} XLM`)}, out ${theft.ledger - hatch.ledger} ledgers (~${Math.round((theft.ledger - hatch.ledger) * 5.8 / 6) / 10} min) before the first theft.`);
      console.log(`${bold("Alice")} ${red(`lost 52.48%: ${n(first.alice_in_pool)} → ${n(first.alice_in_pool * 0.4752)} XLM`)}.`);
      console.log(dim("\nReproduce: cargo test -p hatch_tests yieldblox_replay -- --nocapture (method: docs/BACKTEST.md)"));
    },
  },
};

if (!commands[cmd]) {
  console.log(`${bold("hatch")}: get out of a Stellar DeFi pool before it's drained.

Sign once. If the pool shows a warning sign of an attack, your deposit goes
straight back to your wallet. Nobody, not even Hatch, can send it anywhere else.

${bold("Commands")}
${Object.values(commands).map((x) => "  hatch " + x.help).join("\n")}

${bold("Who you are")}
  --as <name>    a key saved in the Stellar CLI (stellar keys generate <name>)
  HATCH_SECRET   or the secret key in this environment variable
  Your key is never passed as a plain argument, logged or sent anywhere.`);
  process.exit(cmd === "help" || cmd === "--help" ? 0 : 1);
}
try {
  await commands[cmd].run();
} catch (e) {
  fail(plain(e));
}
