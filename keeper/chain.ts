// The real Chain: Soroban RPC with failover across several endpoints.
import { Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";
import type { Chain, ChainEvent } from "./core.ts";

export function rpcChain(rpcUrls: string[], passphrase: string, hatch: string, keeper: Keypair): Chain {
  let i = 0;
  const net = () => ({ rpcUrl: rpcUrls[i % rpcUrls.length], passphrase, hatch });
  /** Run against the current RPC; on a network error move to the next one and retry once. */
  async function withRpc<T>(f: (n: h.Net) => Promise<T>): Promise<T> {
    try {
      return await f(net());
    } catch (e: any) {
      if (!/fetch|network|ECONN|ETIMEDOUT|socket|50\d/i.test(String(e?.message ?? e))) throw e;
      i++;
      return f(net());
    }
  }

  return {
    latestLedger: () => withRpc(async (n) => (await h.server(n).getLatestLedger()).sequence),

    events: (start, contracts) =>
      withRpc(async (n) => {
        const out: ChainEvent[] = [];
        // shortcut: RPC allows 5 filters × 5 contracts = 25 watched contracts; shard keepers beyond that
        const filters = [];
        for (let k = 0; k < contracts.length && filters.length < 5; k += 5)
          filters.push({ type: "contract" as const, contractIds: contracts.slice(k, k + 5) });
        let cursor: string | undefined;
        for (;;) {
          const r: any = await h
            .server(n)
            .getEvents(cursor ? { filters, cursor, limit: 200 } : { filters, startLedger: start, limit: 200 });
          for (const ev of r.events)
            out.push({
              ledger: ev.ledger,
              contract: String(ev.contractId?.contractId?.() ?? ev.contractId),
              topic: ev.topic.map((t: xdr.ScVal) => scValToNative(t)),
              value: scValToNative(ev.value),
            });
          if (r.events.length < 200) break;
          cursor = r.cursor;
        }
        return out;
      }),

    entry: (idHex) => withRpc((n) => h.getEntry(n, keeper.publicKey(), h.unhex(idHex))),

    fire: (idHex, auth) =>
      withRpc(async (n) => {
        const { tx } = await h.prepareTrigger(n, keeper.publicKey(), h.unhex(idHex), Buffer.from(auth));
        tx.sign(keeper);
        return (await h.send(n, tx)).hash;
      }),
  };
}
