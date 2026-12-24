// The watcher's live screen: one pure function from state + time to text.
// Used by the watcher in a terminal (bot/autopilot.ts, bot/view.ts) and by the website,
// so the site shows exactly what a watcher prints. No Node or browser imports here.

export type PoolLine = { name: string; status: number | null; recordedAgo: number | null };
export type WatchState = {
  net: string;
  me: string; // the watcher's address, or "" when there isn't one (the website)
  round: number; // the watcher's round; on the website (no `me`), the latest block
  live: boolean;
  watchers: number | null; // accounts seen recording pools in the last 6 hours
  vaults: number;
  withMoney: number | null;
  /** smart wallets guarded by hatch_shield */
  shields?: number;
  /** which checks this watcher runs, e.g. "public rules · AI alarm 4c20a443 · AI review on" */
  tiers?: string;
  pools: PoolLine[];
  recent: string[]; // newest last
};

const EYES = ["o  o", "o  o", "o o ", "o o ", "o  o", " o o", " o o", "o  o", "-  -"];
const WAVES = ["    ", ")   ", "))  ", ")))", ")) ", ")   "];
export const STATUS = ["open", "open", "on ice", "on ice", "frozen", "frozen", "setting up"];
const SPIN = "◐◓◑◒";

export const ago = (s: number | null) => (s == null ? "never" : s < 90 ? `${Math.round(s)} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`);
export const short = (a: string) => (a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);
export const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s + " ".repeat(n - s.length));

/** One frame. `t` counts frames (the terminal draws ~5 a second). */
export function screen(s: WatchState, t: number, color = true): string {
  const c = (code: number, x: string) => (color ? `\x1b[${code}m${x}\x1b[0m` : x);
  const dim = (x: string) => c(2, x);
  const art = [
    "    .--.    ",
    `   /${EYES[Math.floor(t / 3) % EYES.length]}\\   `,
    "   ( \\/ )   ",
    " .-/\\/\\/\\-. ",
    " |        | ",
    " '-.____.-' ",
  ];
  const wave = WAVES[Math.floor(t / 2) % WAVES.length].padEnd(4);
  const starting = !s.live && s.round === 0;
  const beat = s.live ? (t % 10 < 5 ? c(32, "●") : c(32, "○")) : starting ? c(33, "○") : c(31, "●");
  const panel = [
    `${c(1, "HATCH WATCHER")}   ${dim(`${s.net}${s.me ? ` · ${short(s.me)}` : ""}`)}`,
    `${beat} ${s.live ? "live" : starting ? "starting" : "can't reach Stellar"} ${dim("·")} ${SPIN[t % 4]} ${s.me ? `round ${s.round}` : `block ${s.round.toLocaleString("en-US")}`} ${dim("· checks every ~5 s")}`,
    `${c(1, s.watchers == null ? "…" : String(s.watchers))} watcher${s.watchers === 1 ? "" : "s"} seen in the last 6 h`,
    `${c(1, String(s.vaults))} vault${s.vaults === 1 ? "" : "s"}${s.withMoney == null ? "" : ` ${dim("·")} ${s.withMoney} with money to protect`}${s.shields ? ` ${dim("·")} ${s.shields} shielded wallet${s.shields === 1 ? "" : "s"}` : ""}`,
    dim("each vault checks every request itself"),
    dim(s.tiers ? `checks: ${s.tiers}` : ""),
  ];
  const out = art.map((a, i) => `${c(36, a)}${i === 1 ? c(36, wave) : "    "}${panel[i]}`);
  out.push("", dim(`  ${pad("POOL", 30)}${pad("STATUS", 12)}LAST RECORD`));
  const scan = Math.floor(t / 4) % Math.max(1, s.pools.length);
  s.pools.forEach((p, i) => {
    const st = p.status == null ? "?" : (STATUS[p.status] ?? String(p.status));
    const stc = p.status != null && p.status >= 2 ? c(31, pad(st, 12)) : pad(st, 12);
    out.push(`${i === scan ? c(36, "› ") : "  "}${pad(p.name, 30)}${stc}${ago(p.recordedAgo)}`);
  });
  out.push("", dim("  RECENT"));
  const recent = s.recent.slice(-4);
  for (const r of recent) out.push(`  ${r}`);
  if (!recent.length) out.push(dim("  nothing to do yet: no rule is true, so nothing was sent"));
  return out.join("\n");
}
