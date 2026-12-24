import { test } from "node:test";
import assert from "node:assert/strict";
import { draw, parseAmount, press, type State } from "./tui-screen.ts";

const G = "GA6SIV2YHZZ4A2QFU5Z7NLPNFBHYMNEQ27GZL6H42TWWSCOGWFECZXDZ";
const tx = "a".repeat(64);
const pool = (id: string, bps: number, status = 1) => ({ id, name: id, status, bps, hours: 24, supplied: 1e12, borrowed: 4e11, recordedAgo: 12, review: { verdict: 2, note: "utilization is high ".repeat(8) } });
const state = (over: Partial<State> = {}): State => ({
  tab: 1, coin: "XLM", me: G, canSign: true, names: { A: "Harbor (Hatch test pool)", B: "Meadow (Hatch test pool)", C: "Not on the list" },
  pools: [pool("A", 100), pool("B", 300, 4), pool("C", 900)],
  vault: { id: "CALE364OUAFNDZZU7373NQF6ZWSAKVNTADYK3VIBBYC6NBTGSNKKXNWY", phase: 0, pool: null, value: 0n, warning: null, canExitNow: true, rules: { pools: ["A", "B"], min_gain_bps: 50, max_moves_week: 3, cooldown: 17280, price_jump_bps: 5000, exit_status: 4, ai_exit: true, min_hold: 1440, tip: 1000000n, peg_bps: 0, model_pin: null } },
  balance: 1_000_000_000n, watch: { net: "testnet", me: "", round: 1, live: true, watchers: 2, vaults: 4, withMoney: null, pools: [], recent: [] },
  events: [{ kind: "exited", ledger: 6400036, tx, d: { amount: 499000003n, pool: "A", reason: 2, remaining: 0n } }],
  drills: [{ kind: "shield", at: "2026-12-23T11:03:50Z", deposited: "499999999", attack: { tx, ledger: 1 }, exit: { tx, ledger: 3, amount: "499000003" } }],
  replay: [{ reason: "AI alarm alone", lead: -37, deposited: 100, received: 100 }],
  ask: null, note: null, busy: "", updatedAt: 1, failed: false, ...over,
});
const type = (s: State, text: string) => { for (const ch of text) press(s, ch, ch); };

test("a deposit is sent only after y, for the exact amount, into the best open pool on the list", () => {
  const s = state();
  press(s, "d");
  type(s, "25.5");
  assert.equal(press(s, "return"), null);
  assert.match(draw(s, 1, 0, 40, false).join("\n"), /Put 25\.5 XLM into Harbor from GA6S…ZXDZ\?/);
  assert.deepEqual(press(s, "y"), { kind: "deposit", amount: 255_000_000n, pool: "A" });
  assert.equal(press(s, "y"), null, "a second y does nothing");
});

test("nothing is sent on any other key, while busy, or for a wallet we can't sign for", () => {
  const inPool = () => { const s = state(); s.vault!.pool = "A"; s.vault!.phase = 1; return s; };
  for (const key of ["return", "n", "escape", "q", "w"]) {
    const s = inPool();
    press(s, "w");
    assert.equal(s.ask?.kind, "withdraw");
    assert.equal(press(s, key), null);
    assert.equal(s.ask, null);
  }
  for (const over of [{ canSign: false }, { busy: "Sent" }, { tab: 0 }] as Partial<State>[]) {
    const s = Object.assign(inPool(), over);
    press(s, "w");
    press(s, "d");
    assert.equal(s.ask, null);
  }
  const s = inPool();
  press(s, "w");
  assert.deepEqual(press(s, "y"), { kind: "withdraw" });
});

test("amounts are exact and limited to what the wallet can spare", () => {
  assert.equal(parseAmount("1.0000001", "XLM", 100_000_000n), 10_000_001n);
  assert.equal(parseAmount("8", "XLM", 100_000_000n), 80_000_000n);
  for (const bad of ["", "-5", "1e3", "abc", "0.5", "8.1", "1.00000001"]) assert.equal(typeof parseAmount(bad, "XLM", 100_000_000n), "string", bad);
  assert.equal(parseAmount("10", "USDC", 100_000_000n), 100_000_000n, "USDC needs no XLM kept back");
  assert.equal(typeof parseAmount("5", "XLM", null), "string");
});

test("looking up another wallet drops the old wallet's vault and signing", () => {
  const s = state();
  press(s, "a");
  press(s, "", "G123");
  press(s, "return");
  assert.match(s.note!.text, /isn't a Stellar address/);
  s.ask = { kind: "address", text: "" };
  press(s, "", G.replace("GA", "GB"));
  assert.deepEqual(press(s, "return"), { kind: "reload" });
  assert.equal(s.canSign, false);
  assert.equal(s.vault, undefined);
});

test("every tab fits 80 columns and the window's height, and keeps the key help", () => {
  for (let tab = 0; tab < 4; tab++)
    for (const height of [14, 24, 60]) {
      const lines = draw(state({ tab }), 1, 0, height, false);
      assert.ok(lines.length <= height, `tab ${tab}: ${lines.length} lines in ${height}`);
      for (const l of lines) assert.ok(l.length <= 80, `tab ${tab}: ${l.length} columns: ${l}`);
      assert.match(lines.at(-1)!, /q quit/);
    }
});

test("text from the chain can't send terminal codes", () => {
  const s = state({ tab: 0 });
  s.pools![0].review!.note = "ok\x1b[2J\x1b]0;x\x07";
  s.names.A = "Har\x1b[2Jbor";
  assert.doesNotMatch(draw(s, 1, 0, 60, false).join("\n"), /[\x00-\x09\x0b-\x1f]/);
});

test("a warning sign that couldn't be read is never shown as none", () => {
  const s = state();
  Object.assign(s.vault!, { pool: "A", phase: 1, warning: undefined });
  assert.match(draw(s, 1, 0, 60, false).join("\n"), /Warning sign\s+couldn't check/);
});

test("k asks for a CLI key name and hands it to the app", () => {
  const s = state();
  press(s, "k");
  assert.equal(s.ask?.kind, "key");
  for (const ch of "my key") press(s, ch, ch);
  assert.equal(press(s, "return"), null); // a space isn't a key name
  assert.match(s.note!.text, /stellar keys ls/);
  s.ask = { kind: "key", text: "my-key" };
  assert.deepEqual(press(s, "return"), { kind: "key", name: "my-key" });
  assert.equal(s.ask, null);
});

test("a view-only wallet still sees its vault, its rules and what is left after a partial exit", () => {
  const s = state({ canSign: false, coin: "USDC" });
  s.vault!.rules = { ...s.vault!.rules, peg_bps: 200, model_pin: new Uint8Array([0xab, 0xcd, 0xef, 0x01]) };
  s.events![0].d.remaining = 20_000_000n;
  const out = draw(s, 1, 0, 60, false).join("\n");
  for (const want of [/View only/, /In the vault/, /USDC 2% or more off \$1/, /model abcdef01/, /2 USDC still in the pool/]) assert.match(out, want);
});
