// Exit plugins: find a user's positions in a protocol, build its exit call, and
// suggest alarms. A buggy plugin can only cause a revert: the contracts check
// that the owner is paid.
import * as h from "./hatch.ts";

export type Position = {
  plugin: string;
  label: string;
  pool: string;
  asset: string; // token the user gets back
  /** best estimate of what the user would receive, in the token's units */
  amount: bigint;
  meta: Record<string, any>;
};

export type Exit = { target: string; func: string; args: any[] };

export interface ExitPlugin {
  id: string;
  findPositions(net: h.Net, user: string): Promise<Position[]>;
  /** share: 1 = everything, 0.5 / 0.25 = backup tranches */
  buildExit(p: Position, user: string, share: number): Exit;
  alarmHints(net: h.Net, user: string, p: Position): Promise<h.Alarm[]>;
}

const SCALAR_12 = 1_000_000_000_000n;
const part = (x: bigint, share: number) => (x * BigInt(Math.round(share * 100))) / 100n;

/** Blend V2 lending pools: plain supply (type 1) and collateral (type 3) without debt. */
export function blend(pools: { id: string; name: string }[], symbols: Record<string, string> = {}): ExitPlugin {
  return {
    id: "blend-v2",
    async findPositions(net, user) {
      const out: Position[] = [];
      for (const pool of pools) {
        const pos = await h.read(net, user, pool.id, "get_positions", [h.addr(user)]);
        if (Object.keys(pos.liabilities ?? {}).length) continue; // v1 scope: no debt
        const list: string[] = await h.read(net, user, pool.id, "get_reserve_list", []);
        for (const [kind, reqType] of [["supply", 1], ["collateral", 3]] as const) {
          for (const [idx, bTokens] of Object.entries(pos[kind] ?? {})) {
            const asset = list[Number(idx)];
            const r = await h.read(net, user, pool.id, "get_reserve", [h.addr(asset)]);
            const amount = (BigInt(bTokens as any) * BigInt(r.data.b_rate)) / SCALAR_12;
            out.push({
              plugin: "blend-v2",
              label: `${pool.name}: ${symbols[asset] ?? asset.slice(0, 6)} ${kind}`,
              pool: pool.id,
              asset,
              amount,
              meta: { reqType, reserves: list, oracle: (await h.read(net, user, pool.id, "get_config", [])).oracle },
            });
          }
        }
      }
      return out;
    },
    buildExit(p, user, share) {
      const amount = share >= 1 ? h.I128_MAX : part(p.amount, share);
      return h.blendExit(p.pool, user, p.asset, amount, p.meta.reqType);
    },
    async alarmHints(net, user, p) {
      const others = (p.meta.reserves as string[]).filter((a) => a !== p.asset);
      // Many pools price through an adapter that only has lastprice(), so a jump can't be
      // read there. Watch the raw feeds behind it instead: in the YieldBlox replay the raw
      // Reflector feed showed the fake price 56 ledgers before the first borrow, and an
      // alarm on the adapter never fired (docs/BACKTEST.md).
      let feeds: string[] = [p.meta.oracle];
      try {
        const cfg = await h.read(net, user, p.meta.oracle, "oracles", []);
        if (cfg?.length) feeds = cfg.map((o: any) => o.address);
      } catch {
        /* not an adapter: the pool reads a SEP-40 feed directly */
      }
      return [
        // a price jump on any other reserve (collateral someone could pump)
        ...feeds.flatMap((oracle) => others.map((a) => ({ kind: "OracleJump" as const, oracle, asset: { stellar: a }, maxBps: 5000 }))),
        { kind: "PoolStatus", pool: p.pool, minStatus: 2 },
        { kind: "Utilization", pool: p.pool, asset: p.asset, maxBps: 9000 },
        { kind: "CodeChanged", contract: p.meta.oracle, wasmHex: "" }, // app fills the current hash
      ];
    },
  };
}

/** Comet weighted AMM pools: LP tokens. */
export function comet(pools: { id: string; name: string }[]): ExitPlugin {
  return {
    id: "comet",
    async findPositions(net, user) {
      const out: Position[] = [];
      for (const pool of pools) {
        const lp = BigInt(await h.read(net, user, pool.id, "balance", [h.addr(user)]));
        if (lp === 0n) continue;
        const tokens: string[] = await h.read(net, user, pool.id, "get_tokens", []);
        out.push({ plugin: "comet", label: `${pool.name}: LP`, pool: pool.id, asset: tokens[0], amount: lp, meta: { tokens, lp } });
      }
      return out;
    },
    buildExit(p, user, share) {
      return h.cometExit(p.pool, user, part(p.meta.lp, share), p.meta.tokens.length);
    },
    async alarmHints(_n, _u, p) {
      return [{ kind: "AmmLoss", amm: p.pool, maxBps: 1000 }];
    },
  };
}
