// The private AI models this watcher can prove with. A vault accepts alarms only from the model its
// owner approved, so after a new model goes live the old one is still needed for vaults that haven't
// switched. Keep the newest in the model folder itself and older ones in subfolders of it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import * as h from "../sdk/hatch.ts";

/** Model hash → its folder. `fallback` names a model saved without its vk.json. */
export function loadModels(dir: string, fallback: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  const subs = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(dir, d.name));
  for (const d of [dir, ...subs]) {
    if (!existsSync(path.join(d, "pk.bin")) || !existsSync(path.join(d, "model.json"))) continue;
    const vk = path.join(d, "vk.json");
    const hash = existsSync(vk) ? String(JSON.parse(readFileSync(vk, "utf8")).model_hash) : d === dir ? fallback : null;
    if (hash && !out.has(hash)) out.set(hash, d);
  }
  return out;
}

/** The model a vault accepts: the one its owner approved, or the live one if the owner approved none. */
export const modelFor = (pin: Uint8Array | null | undefined, live: string) => (pin ? Buffer.from(pin).toString("hex") : live);

const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
export const i64s = (xs: (number | bigint)[]) => h.vec(xs.map((x) => nativeToScVal(BigInt(x), { type: "i64" })));
/** What `hatch-zk prove` prints, as the contracts' Proof struct. */
export function proofVal(printed: string): xdr.ScVal {
  const { a, b, c } = JSON.parse(printed);
  return h.struct({ a: bytes(a), b: bytes(b), c: bytes(c) });
}
/** The vault's `alarm` argument. */
export const alarmVal = (model: string, from: number, to: number, features: (number | bigint)[], printed: string) =>
  h.struct({ features: i64s(features), from: h.u32(from), model: bytes(model), proof: proofVal(printed), to: h.u32(to) });

/** Ledgers of a pool's stored snapshots, newest first (the pool log keeps the last 16). */
export async function snapLedgers(srv: rpc.Server, memory: string, pool: string): Promise<number[]> {
  const e = await srv.getContractData(memory, h.vec([h.sym("Fast"), h.addr(pool)]), rpc.Durability.Persistent).catch((err) => {
    if (err?.code === 404) return null; // never recorded
    throw err;
  });
  const snaps: any[] = e ? scValToNative((e.val as any).contractData.val) : [];
  return snaps.map((s) => Number(s.ledger)).reverse();
}

const LOOK_BACK = 40; // ledgers, ~3 minutes
/** The newest snapshot, then the older ones to compare it with: the one before it, and all from the last
 *  ~3 minutes. By age, not count, so extra snapshots can't push the calm one before an attack out of view. */
export const baselines = (newestFirst: number[]) => newestFirst.filter((l, i) => i < 2 || newestFirst[0] - l <= LOOK_BACK);
