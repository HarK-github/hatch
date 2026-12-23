// What a watcher should do for one vault this round. Pure, so it can be tested;
// the contracts check every rule again, so a wrong choice here costs a failed
// simulation, never money.

export type VaultView = {
  id: string;
  phase: "Idle" | "Active" | "Exiting";
  pool: string | null;
  aiExit: boolean;
  pools: string[];
  lastMove: number;
  cooldown: number;
};

export type Facts = {
  ledger: number;
  /** vault.warning(): a public reason to exit right now, if any */
  warning: number | null;
  /** the private model's verdict on the live pair for the vault's pool (tier 1), if this watcher runs it */
  modelAlarm: boolean;
  /** quote(to) in bps per year for each other allowed pool that has history */
  quotes: Record<string, number>;
};

export type Action =
  | { kind: "exit"; reason: "continuing" | "public" }
  | { kind: "prove-and-exit" }
  | { kind: "rebalance"; to: string; gainBps: number }
  | { kind: "none" };

export function decide(v: VaultView, f: Facts, minGainBps: number): Action {
  if (v.phase === "Exiting") return { kind: "exit", reason: "continuing" };
  if (v.phase !== "Active" || !v.pool) return { kind: "none" };
  if (f.warning !== null) return { kind: "exit", reason: "public" };
  if (v.aiExit && f.modelAlarm) return { kind: "prove-and-exit" };
  if (f.ledger < v.lastMove + v.cooldown) return { kind: "none" };
  let best: { to: string; gainBps: number } | null = null;
  for (const to of v.pools) {
    const g = f.quotes[to];
    if (to === v.pool || g === undefined || g < minGainBps) continue;
    if (!best || g > best.gainBps) best = { to, gainBps: g };
  }
  return best ? { kind: "rebalance", ...best } : { kind: "none" };
}

/** True for expected contract refusals (e.g. Cooldown, NotBetter, NoReason), false for real bot/RPC/fee failures. */
export function isExpectedRevert(message: string): boolean {
  return /Error\(Contract, #\d+\)/.test(message);
}

/** Keep the container healthy only when RPC worked and there are no persistent non-contract failures. */
export function isHealthyRound(rpcOk: boolean, unexpectedErrors: number, consecutiveFailedRounds: number): boolean {
  return rpcOk && (unexpectedErrors === 0 || consecutiveFailedRounds < 3);
}

/** Start each round at a vault picked from this watcher's address, so several watchers spread
 *  over the list instead of all racing for the first vault. */
export function rotate<T>(ids: T[], me: string): T[] {
  if (!ids.length) return ids;
  let h = 0;
  for (const c of me) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const k = h % ids.length;
  return [...ids.slice(k), ...ids.slice(0, k)];
}

/** Exits first (money at risk), then moves. */
export const urgency = (a: Action) => (a.kind === "exit" || a.kind === "prove-and-exit" ? 0 : a.kind === "rebalance" ? 1 : 2);

/**
 * Next test-feed price: toward the real market price, at most `maxStep` (a fraction) per refresh,
 * so the feed can never fake a jump past the smallest rule (20%). No market price: hold.
 */
export function stepToward(current: bigint, market: bigint | null, maxStep = 0.05): bigint {
  if (market == null || market <= 0n || current <= 0n) return current > 0n ? current : (market ?? current);
  const bps = BigInt(Math.round(maxStep * 10_000));
  const hi = (current * (10_000n + bps)) / 10_000n;
  const lo = (current * (10_000n - bps)) / 10_000n;
  return market > hi ? hi : market < lo ? lo : market;
}
