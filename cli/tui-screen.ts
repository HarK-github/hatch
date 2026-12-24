// The terminal app's screens and keys, as pure functions: state in, text out. No network here.
import { ago, pad, screen, short, STATUS, type WatchState } from "../bot/screen.ts";
import { EXIT_REASONS, LEDGERS_PER_HOUR } from "../sdk/hatch.ts";

export type Coin = "XLM" | "USDC";
export type Pool = { id: string; name: string; status: number | null; bps: number | null; hours: number; supplied: number; borrowed: number; recordedAgo: number | null; /** null = never reviewed, undefined = couldn't be read */
  review: { verdict: number; note: string } | null | undefined };
export type Event = { kind: string; ledger: number; tx: string; d: any };
export type Vault = {
  id: string;
  phase: number;
  pool: string | null;
  value: bigint | null;
  /** the vault's live warning sign; null = none, undefined = couldn't be read */
  warning: number | null | undefined;
  rules: any;
  /** older vaults have no exit_now */
  canExitNow: boolean;
};
export type Drill = { kind: string; at: string; deposited: string; attack: { tx: string; ledger: number }; exit: { tx: string; ledger: number; amount: string } | null };
export type Ask =
  | { kind: "address"; text: string }
  | { kind: "key"; text: string }
  | { kind: "amount"; text: string }
  | { kind: "deposit"; amount: bigint; pool: string }
  | { kind: "withdraw" };
export type State = {
  tab: number;
  coin: Coin;
  me: string; // the wallet being looked at, or ""
  canSign: boolean;
  names: Record<string, string>;
  pools: Pool[] | null;
  vault: Vault | null | undefined; // undefined = still loading
  balance: bigint | null;
  events: Event[] | null;
  watch: WatchState | null;
  drills: Drill[];
  /** the YieldBlox replay: who got out, and how many blocks before (+) or after (-) the first borrow */
  replay: { reason: string; lead: number; deposited: number; received: number }[];
  ask: Ask | null;
  note: { text: string; bad: boolean; tx?: string } | null;
  busy: string;
  updatedAt: number; // ms of the last good refresh, 0 = never
  failed: boolean; // the last refresh failed
};

export const TABS = ["Pools", "My vault", "Watchers", "Track record"];
const VERDICT = ["fine", "watch", "stop moves in", "warn users"];
const PHASE = ["empty", "earning", "leaving the pool"];
const EXPLORER = "https://stellar.expert/explorer/testnet";
/** Left in the wallet for network fees when depositing XLM. */
const FEE_KEEP = 2;

const num = (n: number, dp = 2) => n.toLocaleString("en-US", { maximumFractionDigits: dp });
const pct = (bps: number) => `${num(bps / 100)}%`;
export const money = (stroops: bigint | string, coin: string) => `${num(Number(stroops) / 1e7)} ${coin}`;
const hoursWords = (ledgers: number) => (ledgers < LEDGERS_PER_HOUR * 48 ? `${num(ledgers / LEDGERS_PER_HOUR, 1)} h` : `${num(ledgers / LEDGERS_PER_HOUR / 24, 1)} days`);
/** On-chain and pasted text goes to the terminal: drop control characters, or it could redraw the screen. */
export const clean = (s: unknown) => String(s ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
export function wrap(s: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of clean(s).split(" ")) {
    if (line && line.length + 1 + word.length > width) {
      out.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return line ? [...out, line] : out;
}

/** Same rule as the website: a nearly fully lent testnet pool shows an unrealistic rate. */
const skewed = (p: Pool) => p.borrowed > p.supplied * 0.9 || (p.bps ?? 0) > 5000;

export const bestPool = (s: State): string | null => {
  const allowed: string[] = s.vault?.rules.pools ?? [];
  return (s.pools ?? []).filter((p) => allowed.includes(p.id) && p.status != null && p.status <= 1).sort((a, b) => (b.bps ?? -1) - (a.bps ?? -1))[0]?.id ?? null;
};

/** Text to stroops, or why it can't be deposited. */
export function parseAmount(text: string, coin: Coin, balance: bigint | null): bigint | string {
  if (!/^\d{1,12}(\.\d{1,7})?$/.test(text)) return `Enter an amount like 25 or 25.5 ${coin}.`;
  const [whole, part = ""] = text.split(".");
  const n = BigInt(whole) * 10_000_000n + BigInt(part.padEnd(7, "0"));
  if (n < 10_000_000n) return `Enter at least 1 ${coin}. Smaller amounts can't cover the watcher fee for a move.`;
  if (balance === null) return "Couldn't read your wallet balance yet. Press r, then try again.";
  const most = balance - (coin === "XLM" ? BigInt(FEE_KEEP) * 10_000_000n : 0n);
  if (n > most) return `You can put in at most ${money(most > 0n ? most : 0n, coin)}${coin === "XLM" ? ` (${FEE_KEEP} XLM stays for fees)` : ""}.`;
  return n;
}

export type Do = { kind: "quit" | "refresh" | "reload" } | { kind: "key"; name: string } | { kind: "deposit"; amount: bigint; pool: string } | { kind: "withdraw" } | null;

/** One key press. Changes the state and says what the app must do. Money moves only from a `y` on a confirm question. */
export function press(s: State, key: string, text = ""): Do {
  if (key === "ctrl+c") return { kind: "quit" };
  const a = s.ask;
  if (a) {
    if (key === "escape") return (s.ask = null);
    if (a.kind === "deposit" || a.kind === "withdraw") {
      s.ask = null;
      if (key !== "y") {
        s.note = { text: "Cancelled. Nothing was signed.", bad: false };
        return null;
      }
      return a.kind === "deposit" ? { kind: "deposit", amount: a.amount, pool: a.pool } : { kind: "withdraw" };
    }
    if (key === "backspace") a.text = a.text.slice(0, -1);
    else if (key === "return") {
      if (a.kind === "key") {
        const name = a.text.trim();
        if (!/^[\w.-]+$/.test(name)) s.note = { text: "Type the name of a key from your Stellar CLI (see them with: stellar keys ls).", bad: true };
        else {
          s.ask = s.note = null;
          return { kind: "key", name };
        }
      } else if (a.kind === "address") {
        const g = a.text.trim();
        if (!/^G[A-Z2-7]{55}$/.test(g)) s.note = { text: "That isn't a Stellar address. It starts with G and has 56 characters.", bad: true };
        else {
          s.ask = s.note = null;
          if (g === s.me) return null;
          Object.assign(s, { me: g, canSign: false, vault: undefined, events: null, balance: null });
          return { kind: "reload" };
        }
      } else {
        const n = parseAmount(a.text.trim(), s.coin, s.balance);
        const pool = s.vault?.pool ?? bestPool(s);
        if (typeof n === "string") s.note = { text: n, bad: true };
        else if (!pool) s.note = { text: "No open pool on your list right now, so nothing can go in.", bad: true };
        else {
          s.note = null;
          s.ask = { kind: "deposit", amount: n, pool };
        }
      }
    } else if (text) a.text = (a.text + clean(text)).slice(0, 60);
    return null;
  }
  if (key === "q") return { kind: "quit" };
  s.note = null;
  if (/^[1-4]$/.test(key)) s.tab = Number(key) - 1;
  else if (key === "tab" || key === "right") s.tab = (s.tab + 1) % TABS.length;
  else if (key === "left") s.tab = (s.tab + TABS.length - 1) % TABS.length;
  else if (key === "r") return { kind: "refresh" };
  else if (s.busy) return null; // a transaction is on its way: don't change wallet, coin or start another
  else if (key === "c") {
    Object.assign(s, { coin: s.coin === "XLM" ? "USDC" : "XLM", pools: null, vault: undefined, events: null, balance: null });
    return { kind: "reload" };
  } else if (key === "a" || key === "k") {
    s.tab = 1;
    s.ask = { kind: key === "a" ? "address" : "key", text: "" };
  } else if (s.tab === 1 && s.canSign && s.vault) {
    if (key === "d") {
      if (s.vault.phase === 2) s.note = { text: "Your vault is finishing an exit. Try again when it's done.", bad: true };
      else s.ask = { kind: "amount", text: "" };
    } else if (key === "w") {
      if (s.vault.pool) s.ask = { kind: "withdraw" };
      else s.note = { text: "There is nothing in your vault to take out.", bad: true };
    }
  }
  return null;
}

/** The whole screen. Lines are cut to `height`, keeping the header and the key help. */
export function draw(s: State, now: number, t: number, height = 40, color = true): string[] {
  const c = (code: number, x: string) => (color ? `\x1b[${code}m${x}\x1b[0m` : x);
  const dim = (x: string) => c(2, x);
  const green = (x: string) => c(32, x);
  const red = (x: string) => c(31, x);
  const link = (url: string, label: string) => (color ? `\x1b]8;;${url}\x1b\\\x1b[4m${label}\x1b[24m\x1b]8;;\x1b\\` : label);
  const tx = (hash: string, label = short(hash)) => link(`${EXPLORER}/tx/${hash}`, label);
  const name = (id: string) => clean(s.names[id] ?? short(id)).replace(/ \(.*\)$/, "");
  const poolLink = (id: string, width = 0) => link(`${EXPLORER}/contract/${id}`, name(id)) + " ".repeat(Math.max(0, width - name(id).length));

  const head = [
    `  Hatch  ${dim(`testnet · ${s.coin} · ${s.me ? short(s.me) : "no wallet picked"}${s.me ? (s.canSign ? "" : " (view only)") : ""}`)}`,
    "  " + TABS.map((x, i) => (i === s.tab ? c(36, `[${i + 1} ${x}]`) : ` ${i + 1} ${x} `)).join(" "),
    "",
  ];
  const body: string[] = [];
  const row = (label: string, value: string) => body.push(`  ${dim(pad(label, 16))}${value}`);

  if (s.tab === 0) {
    if (!s.pools) body.push(dim("  Reading the pools…"));
    else {
      body.push(dim(`  ${pad("POOL", 18)}${pad("PAID, A YEAR", 14)}${pad("DEPOSITS", 16)}${pad("LENT OUT", 10)}${pad("STATUS", 10)}CHECKED`));
      for (const p of s.pools) {
        const status = p.status == null ? "?" : (STATUS[p.status] ?? String(p.status));
        const st = pad(status, 10);
        body.push(`  ${poolLink(p.id, 18)}${pad(p.bps == null ? "no history" : `${pct(p.bps)}${skewed(p) ? " *" : ""}`, 14)}${pad(`${num(p.supplied / 1e7, 0)} ${s.coin}`, 16)}${pad(p.supplied > 0 ? `${num((p.borrowed / p.supplied) * 100, 1)}%` : "–", 10)}${p.status != null && p.status >= 2 ? red(st) : st}${ago(p.recordedAgo)}`);
      }
      body.push("", dim("  AI REVIEW (it can stop moves into a pool, never move money)"));
      for (const p of s.pools) {
        if (!p.review) body.push(`  ${name(p.id)}: ${p.review === null ? "not reviewed yet" : "couldn't read its review"}`);
        else {
          const [first, ...rest] = wrap(`${name(p.id)}: ${VERDICT[p.review.verdict] ?? "?"}. ${p.review.note}`, 74);
          body.push(`  ${p.review.verdict >= 2 ? red(first) : first}`, ...rest.map((x) => `    ${dim(x)}`));
        }
      }
      body.push("", ...wrap("Paid, a year: what the pool really paid savers lately, stretched to a year. It changes daily." + (s.pools.some(skewed) ? " * Skewed testnet rate: almost all of the pool is lent out, or the rate is far above what you'd see on mainnet." : ""), 74).map((x) => dim(`  ${x}`)));
    }
  } else if (s.tab === 1) {
    const v = s.vault;
    if (s.me && !s.canSign) body.push(dim("  View only. Press k and type a Stellar CLI key name to deposit and withdraw."), "");
    if (!s.me) body.push("  Press a and paste a Stellar address to see its vault (view only).", "  Press k and type a Stellar CLI key name to also deposit and withdraw.", dim("  Your keys: stellar keys ls"));
    else if (v === undefined) body.push(dim("  Reading the vault…"));
    else if (v === null) body.push(`  This wallet has no ${s.coin} vault yet.`, `  Set one up at ${link("https://hatch-plum.vercel.app", "hatch-plum.vercel.app")}, or press c to look for ${s.coin === "XLM" ? "a USDC" : "an XLM"} vault.`);
    else {
      const p = s.pools?.find((x) => x.id === v.pool);
      row("In the vault", v.value == null ? "couldn't read it" : money(v.value, s.coin));
      row("In the wallet", s.balance == null ? "couldn't read it" : money(s.balance, s.coin));
      row("State", PHASE[v.phase] ?? "?");
      if (v.pool) {
        row("Pool", `${poolLink(v.pool)}${p?.bps != null ? ` · pays ${pct(p.bps)} a year` : ""}`);
        row("Warning sign", v.warning === undefined ? red("couldn't check") : v.warning === null ? green("none") : red(EXIT_REASONS[v.warning] ?? "a rule fired"));
      }
      row("Contract", link(`${EXPLORER}/contract/${v.id}`, short(v.id)));
      const r = v.rules;
      body.push("", dim("  YOUR RULES"));
      row("Pools", r.pools.map(name).join(", "));
      row("Move when", `another pays ${pct(Number(r.min_gain_bps))} a year more for ${hoursWords(Number(r.min_hold))}, up to ${r.max_moves_week} moves a week`);
      row("Wait", `${hoursWords(Number(r.cooldown))} between moves`);
      row("Leave when", `a price jumps ${pct(Number(r.price_jump_bps))}, the pool is ${STATUS[Number(r.exit_status)] ?? "stopped"}, share value`);
      row("", `drops, ${Number(r.peg_bps) > 0 ? `the pool prices USDC ${pct(Number(r.peg_bps))} or more off $1, ` : ""}or its code changes`);
      row("AI alarm", !r.ai_exit ? "off" : r.model_pin ? `on, model ${Buffer.from(r.model_pin).toString("hex").slice(0, 8)}…` : "on, follows the live model");
      row("Watcher pay", `up to ${money(r.tip, s.coin)} per move or exit; AI exits are free`);
      body.push("", dim("  HISTORY (LAST 6 DAYS)"));
      if (!s.events) body.push(dim("  Reading…"));
      else if (!s.events.length) body.push("  Nothing in the last 6 days.");
      for (const e of (s.events ?? []).slice(0, 8)) {
        const amt = money(e.d.amount ?? 0n, s.coin);
        const what =
          e.kind === "deposited" ? `Added ${amt} to ${name(e.d.pool)}`
          : e.kind === "moved" ? `Moved ${amt} to ${name(e.d.to)} (+${pct(Number(e.d.gain_bps))} a year)`
          : e.kind === "exited" ? `Out of ${name(e.d.pool)} with ${amt}${Number(e.d.remaining) > 0 ? `, ${money(e.d.remaining, s.coin)} still in the pool` : ""}`
          : `Took out ${amt}`;
        body.push(`  ${tx(e.tx, `block ${e.ledger.toLocaleString("en-US")}`)}  ${what}`);
        if (e.kind === "exited") body.push(...wrap(`Why: ${EXIT_REASONS[e.d.reason] ?? "a rule fired"}`, 70).map((x) => dim(`    ${x}`)));
      }
    }
  } else if (s.tab === 2) body.push(...(s.watch ? screen(s.watch, t, color).split("\n") : [dim("  Reading the watchers…")]));
  else {
    if (s.replay.length) {
      body.push(dim("  THE YIELDBLOX ATTACK (FEB 2026), REPLAYED ON A COPY OF THE REAL POOL"));
      for (const p of s.replay) body.push(`  ${p.reason}: out ${Math.abs(p.lead)} blocks ${p.lead >= 0 ? "before" : "after"} the first borrow, ${num((p.received / p.deposited) * 100, 1)}% back`);
      body.push("");
    }
    body.push(dim("  FIRE DRILLS"), ...wrap("Hatch crashes Storm, a test pool used only for drills, then waits to see if a watcher gets the money out.", 74).map((x) => dim(`  ${x}`)), "");
    const words: Record<string, string> = { price: "Fake price", freeze: "Pool frozen", shield: "Fake price, shielded wallet", ai: "Copy of the YieldBlox attack, AI alarm only" };
    for (const d of [...s.drills].reverse().slice(0, 8)) {
      body.push(`  ${d.at.slice(0, 10)}  ${words[d.kind] ?? clean(d.kind)}: ${d.exit ? green(`out in ${d.exit.ledger - d.attack.ledger} blocks, ${num(Number(d.exit.amount) / 1e7)} of ${money(d.deposited, "XLM")} back`) : red("missed")}`);
      body.push(`              ${tx(d.attack.tx, "crash")}${d.exit ? `  ${tx(d.exit.tx, "exit")}` : ""}`);
    }
  }

  const foot: string[] = [""];
  const a = s.ask;
  if (a?.kind === "key") foot.push(`  Stellar CLI key name: ${a.text}▏`, dim("  Enter to use it · Esc to cancel"));
  else if (a?.kind === "address") foot.push(`  Stellar address: ${a.text}▏`, dim("  Enter to look it up · Esc to cancel"));
  else if (a?.kind === "amount") foot.push(`  How much ${s.coin} to put in? ${a.text}▏`, dim("  Enter to continue · Esc to cancel"));
  else if (a?.kind === "deposit") foot.push(`  Put ${money(a.amount, s.coin)} into ${name(a.pool)} from ${short(s.me)}?`, "  Press y to sign and send, any other key to cancel");
  else if (a?.kind === "withdraw") foot.push(`  Take everything out${s.vault?.value != null ? ` (about ${money(s.vault.value, s.coin)})` : ""} to ${short(s.me)}?`, "  Press y to sign and send, any other key to cancel");
  if (s.busy) foot.push(`  ${s.busy}`);
  else if (s.note) foot.push(...wrap(s.note.text, 74).map((x) => `  ${s.note!.bad ? red(x) : green(x)}`), ...(s.note.tx ? [`  ${tx(s.note.tx, "See it on the explorer")}  ${dim(short(s.note.tx))}`] : []));
  if (s.failed) foot.push(red(`  Can't reach Stellar right now.${s.updatedAt ? ` This was read ${ago((now - s.updatedAt) / 1000)}.` : ""}`));
  if (!a) foot.push(dim(`  1-4 · c ${s.coin === "XLM" ? "USDC" : "XLM"} · a address · k key${s.tab === 1 && s.canSign && s.vault ? " · d add · w take out" : ""} · r refresh · q quit`));
  const room = Math.max(1, height - head.length - foot.length);
  const shown = body.length > room ? [...body.slice(0, room - 1), dim("  … make the window taller to see more")] : body;
  return [...head, ...shown, ...foot];
}
