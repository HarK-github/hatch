import { test } from "node:test";
import assert from "node:assert/strict";
import { Keeper, watched, type Chain, type ChainEvent } from "./core.ts";

const HATCH = "CHATCH";
const ORACLE = "CORACLE";
const POOL = "CPOOL";

function order(owner: string, size: bigint) {
  return {
    owner,
    target: POOL,
    func: "submit",
    alarms: [["OracleJump", ORACLE, ["Other", "USTRY"], 5000]],
    min_out: [{ token: "CXLM", amount: size }],
    valid_until: 1_000,
  };
}

/** A fake chain: `ready` decides which orders simulate OK; `sent` records submissions. */
function fakeChain(orders: Record<string, any>, ready: (id: string) => boolean) {
  const sent: string[] = [];
  let ledger = 100;
  let pending: ChainEvent[] = [];
  const chain: Chain = {
    latestLedger: async () => ledger,
    events: async () => {
      const e = pending;
      pending = [];
      return e;
    },
    entry: async (id) => ({ order: orders[id], auth: new Uint8Array([1]), state: 0 }),
    fire: async (id) => {
      if (!ready(id)) throw new Error("HostError: Error(Contract, #6)"); // AlarmNotMet in simulation
      sent.push(id);
      return "tx-" + id;
    },
  };
  return {
    chain,
    sent,
    emit: (e: Partial<ChainEvent>) => pending.push({ ledger, value: null, topic: [], contract: "", ...e } as ChainEvent),
    advance: (n: number) => (ledger += n),
  };
}

const armed = (id: string) => ({ contract: HATCH, topic: ["hatch", "armed", Buffer.from(id, "hex")] });

test("watched lists every alarm's contract and the exit target", () => {
  assert.deepEqual(watched(order("G1", 1n)).sort(), [ORACLE, POOL].sort());
});

test("submits only when the simulation succeeds", async () => {
  let alarm = false;
  const f = fakeChain({ aa: order("G1", 10n) }, () => alarm);
  const k = new Keeper(f.chain, HATCH, () => {});
  f.emit(armed("aa"));
  assert.deepEqual(await k.tick(), []); // armed, but alarm false: nothing sent
  assert.deepEqual(f.sent, []);
  alarm = true;
  f.emit({ contract: ORACLE }); // a price update
  assert.deepEqual(await k.tick(), ["aa"]);
  assert.deepEqual(f.sent, ["aa"]);
});

test("never resubmits a fired order", async () => {
  const f = fakeChain({ aa: order("G1", 10n) }, () => true);
  const k = new Keeper(f.chain, HATCH, () => {});
  f.emit(armed("aa"));
  await k.tick();
  f.emit({ contract: ORACLE });
  f.advance(20); // also forces a sweep
  await k.tick();
  assert.deepEqual(f.sent, ["aa"]);
});

test("forgets orders another keeper fired", async () => {
  let alarm = false;
  const f = fakeChain({ aa: order("G1", 10n) }, () => alarm);
  const k = new Keeper(f.chain, HATCH, () => {});
  f.emit(armed("aa"));
  await k.tick();
  f.emit({ contract: HATCH, topic: ["hatch", "fired", Buffer.from("aa", "hex")] });
  alarm = true;
  f.emit({ contract: ORACLE });
  await k.tick();
  assert.deepEqual(f.sent, []);
  assert.equal(k.open.size, 0);
});

test("tries the biggest tranche first, then smaller ones", async () => {
  // "ab" = 100% tranche (can't land: pool short on liquidity), "cd" = 50% tranche (can)
  const f = fakeChain({ ab: order("G1", 100n), cd: order("G1", 50n) }, (id) => id === "cd");
  const tried: string[] = [];
  const fire = f.chain.fire;
  f.chain.fire = async (id, auth) => (tried.push(id), fire(id, auth));
  const k = new Keeper(f.chain, HATCH, () => {});
  f.emit(armed("cd"));
  f.emit(armed("ab"));
  assert.deepEqual(await k.tick(), ["cd"]);
  assert.deepEqual(tried, ["ab", "cd"]);
});

test("a periodic sweep re-checks orders with no event (e.g. CodeChanged)", async () => {
  let alarm = false;
  const f = fakeChain({ aa: order("G1", 10n) }, () => alarm);
  const k = new Keeper(f.chain, HATCH, () => {});
  f.emit(armed("aa"));
  await k.tick();
  alarm = true; // something changed with no event
  assert.deepEqual(await k.tick(), [], "no event, no sweep yet");
  f.advance(12);
  assert.deepEqual(await k.tick(), ["aa"]);
});
