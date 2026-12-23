import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, isExpectedRevert, isHealthyRound, rotate, urgency, type VaultView, type Facts } from "./decide.ts";
import { canonicalJson, factsHash } from "./review.ts";

const v: VaultView = { id: "V", phase: "Active", pool: "A", aiExit: true, pools: ["A", "B", "C"], lastMove: 0, cooldown: 100 };
const f: Facts = { ledger: 1000, warning: null, modelAlarm: false, quotes: {} };

test("exits first, moves last", () => {
  assert.deepEqual(decide(v, { ...f, warning: 2, modelAlarm: true, quotes: { B: 900 } }, 50), { kind: "exit", reason: "public" });
  assert.deepEqual(decide(v, { ...f, modelAlarm: true, quotes: { B: 900 } }, 50), { kind: "prove-and-exit" });
  assert.deepEqual(decide({ ...v, aiExit: false }, { ...f, modelAlarm: true }, 50), { kind: "none" });
});

test("a partial exit is always finished", () => {
  assert.deepEqual(decide({ ...v, phase: "Exiting" }, f, 50), { kind: "exit", reason: "continuing" });
});

test("moves to the best pool that clears the bar, after the cooldown", () => {
  const q = { A: 5000, B: 120, C: 300 };
  assert.deepEqual(decide(v, { ...f, quotes: q }, 50), { kind: "rebalance", to: "C", gainBps: 300 });
  assert.deepEqual(decide(v, { ...f, quotes: { B: 40 } }, 50), { kind: "none" });
  assert.deepEqual(decide({ ...v, lastMove: 950 }, { ...f, quotes: q }, 50), { kind: "none" });
  assert.deepEqual(decide({ ...v, phase: "Idle", pool: null }, { ...f, quotes: q }, 50), { kind: "none" });
});

test("canonical facts hashing is independent of key order", () => {
  const a = { pool: "P", nested: { b: 2, a: 1 }, list: [{ y: 2, x: 1 }] };
  const b = { list: [{ x: 1, y: 2 }], nested: { a: 1, b: 2 }, pool: "P" };
  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.equal(factsHash(a).toString("hex"), factsHash(b).toString("hex"));
});

test("heartbeat marks persistent non-contract failures unhealthy", () => {
  assert.equal(isExpectedRevert("HostError: Error(Contract, #8)"), true);
  assert.equal(isExpectedRevert("insufficient balance"), false);
  assert.equal(isHealthyRound(true, 0, 0), true);
  assert.equal(isHealthyRound(false, 1, 1), false);
  assert.equal(isHealthyRound(true, 1, 2), true);
  assert.equal(isHealthyRound(true, 1, 3), false);
});

test("watchers start at different vaults and exits go before moves", () => {
  const ids = ["a", "b", "c", "d", "e"];
  const r1 = rotate(ids, "GAAAA"), r2 = rotate(ids, "GBBBB");
  assert.deepEqual([...r1].sort(), ids, "same vaults, just rotated");
  assert.notEqual(r1[0], r2[0], "two watchers start apart");
  assert.deepEqual(rotate([], "G"), []);
  const acts = [{ kind: "rebalance", to: "x", gainBps: 60 }, { kind: "none" }, { kind: "exit", reason: "public" }] as const;
  assert.deepEqual([...acts].sort((a, b) => urgency(a) - urgency(b)).map((a) => a.kind), ["exit", "rebalance", "none"]);
});

test("test feed steps toward the market price, at most 5% a refresh", async () => {
  const { stepToward } = await import("./decide.ts");
  assert.equal(stepToward(1_000_000n, 1_141_717n), 1_050_000n);
  assert.equal(stepToward(1_100_000n, 1_141_717n), 1_141_717n);
  assert.equal(stepToward(1_000_000n, 500_000n), 950_000n);
  assert.equal(stepToward(1_000_000n, null), 1_000_000n);
  assert.equal(stepToward(0n, 1_141_717n), 1_141_717n);
});
