// Keeper logic, independent of the network so it can be tested with a fake chain.
// The keeper has no power: it only submits orders whose trigger simulates OK.

export type ChainEvent = { ledger: number; contract: string; topic: any[]; value: any };

export interface Chain {
  latestLedger(): Promise<number>;
  /** Events emitted by `contracts` from `start` (inclusive). */
  events(start: number, contracts: string[]): Promise<ChainEvent[]>;
  /** The stored order (see hatch_evac `get`). */
  entry(idHex: string): Promise<{ order: any; auth: Uint8Array; state: number }>;
  /** Simulate trigger(id, keeper) with the stored auth; throws if it would revert. Then submit. */
  fire(idHex: string, auth: Uint8Array): Promise<string>;
}

type Tracked = { id: string; watch: string[]; group: string; size: bigint; auth: Uint8Array; validUntil: number };

const SWEEP_EVERY = 12; // ledgers (~1 min): for alarms with no event, e.g. CodeChanged

/** Contracts whose events can change an order's alarms. */
export function watched(order: any): string[] {
  const out = new Set<string>();
  for (const a of order.alarms as any[]) {
    // native decoding of an enum variant: [name, ...fields]; the first field is always the watched contract
    const [, contract] = a as [string, string];
    out.add(String(contract));
  }
  out.add(String(order.target));
  return [...out];
}

export class Keeper {
  chain: Chain;
  hatch: string;
  log: (...a: any[]) => void;
  open = new Map<string, Tracked>();
  cursor = 0;
  lastSweep = 0;

  constructor(chain: Chain, hatch: string, log: (...a: any[]) => void = console.log) {
    this.chain = chain;
    this.hatch = hatch;
    this.log = log;
  }

  async track(id: string) {
    if (this.open.has(id)) return;
    const e = await this.chain.entry(id);
    if (e.state !== 0) return;
    const o = e.order;
    this.open.set(id, {
      id,
      watch: watched(o),
      // tranches of one position share owner + exit target; fire the biggest first
      group: `${o.owner}|${o.target}|${o.func}`,
      size: BigInt(o.min_out?.[0]?.amount ?? 0),
      auth: e.auth,
      validUntil: Number(o.valid_until),
    });
  }

  /** One pass: read new events, decide which orders to re-check, fire what's ready. */
  async tick(): Promise<string[]> {
    const latest = await this.chain.latestLedger();
    if (!this.cursor) this.cursor = latest;
    const contracts = [this.hatch, ...new Set([...this.open.values()].flatMap((t) => t.watch))];
    const events = await this.chain.events(this.cursor, contracts);
    const dirty = new Set<string>();
    for (const ev of events) {
      if (ev.contract === this.hatch) {
        const [, kind, idRaw] = ev.topic;
        const id = Buffer.from(idRaw).toString("hex");
        if (kind === "armed") {
          await this.track(id);
          dirty.add(id);
        } else this.open.delete(id); // fired or cancelled
      } else {
        for (const t of this.open.values()) if (t.watch.includes(ev.contract)) dirty.add(t.id);
      }
    }
    this.cursor = Math.max(this.cursor, latest + 1);
    if (latest - this.lastSweep >= SWEEP_EVERY) {
      this.lastSweep = latest;
      for (const id of this.open.keys()) dirty.add(id);
    }
    for (const t of [...this.open.values()]) if (latest > t.validUntil) this.open.delete(t.id);
    return this.fireAll([...dirty].filter((id) => this.open.has(id)));
  }

  async fireAll(ids: string[]): Promise<string[]> {
    const fired: string[] = [];
    const ordered = ids.map((id) => this.open.get(id)!).sort((a, b) => (a.size > b.size ? -1 : a.size < b.size ? 1 : 0));
    for (const t of ordered) {
      try {
        const hash = await this.chain.fire(t.id, t.auth);
        this.log(`fired ${t.id.slice(0, 8)} tx ${hash}`);
        this.open.delete(t.id);
        fired.push(t.id);
      } catch (e: any) {
        // usual case: alarm not met (simulation reverts). Nothing is submitted.
        const code = String(e?.message ?? e).match(/Error\(Contract, #(\d+)\)/)?.[1];
        if (code === "3" || code === "4") this.open.delete(t.id); // NotOpen / Expired: done for good
      }
    }
    return fired;
  }
}
