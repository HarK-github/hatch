import { test } from "node:test";
import assert from "node:assert/strict";
import { screen, type WatchState } from "./screen.ts";

const s: WatchState = {
  net: "testnet", me: "GA6SIV2YHZZ4A2QFU5Z7NLPNFBHYMNEQ27GZL6H42TWWSCOGWFECZXDZ", round: 7, live: true, watchers: 3, vaults: 4, withMoney: 1,
  pools: [{ name: "Harbor", status: 1, recordedAgo: 12 }, { name: "Storm", status: 4, recordedAgo: null }], recent: ["11:04:01 exit Storm"],
};

test("the screen stays aligned in every frame", () => {
  for (let t = 0; t < 120; t++) {
    const lines = screen(s, t, false).split("\n");
    assert.ok(lines[0].startsWith("    .--.        HATCH WATCHER"), `frame ${t}: ${lines[0]}`);
    assert.match(lines[1].slice(16), /^[●○] live/, `frame ${t}: ${lines[1]}`);
    assert.equal(lines.filter((l) => l.startsWith("› ")).length, 1, "the scanner is on exactly one pool");
  }
  const text = screen(s, 0, false);
  assert.match(text, /GA6S…ZXDZ/);
  assert.match(text, /Storm\s+frozen\s+never/);
  assert.match(text, /3 watchers seen/);
});
