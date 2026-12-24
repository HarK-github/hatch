import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { scValToNative } from "@stellar/stellar-sdk";
import { alarmVal, baselines, loadModels, modelFor } from "./models.ts";

test("the watcher keeps older models, by hash, and skips unfinished folders", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "hatch-models-"));
  const put = (sub: string, hash: string | null, pk = true) => {
    const d = path.join(dir, sub);
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(d, "model.json"), "{}");
    if (pk) writeFileSync(path.join(d, "pk.bin"), "");
    if (hash) writeFileSync(path.join(d, "vk.json"), JSON.stringify({ model_hash: hash }));
  };
  try {
    put("", null);
    put("old", "aa");
    put("no-key", "bb", false);
    put("no-name", null);
    assert.deepEqual([...loadModels(dir, "live")], [["live", dir], ["aa", path.join(dir, "old")]]);
    assert.equal(loadModels(path.join(dir, "missing"), "live").size, 0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a vault's approved model wins over the live one", () => {
  assert.equal(modelFor(new Uint8Array([0xaa]), "live"), "aa");
  assert.equal(modelFor(null, "live"), "live");
  assert.equal(modelFor(undefined, "live"), "live");
});

test("a real proof printed by hatch-zk becomes the vault's alarm argument", () => {
  const printed = readFileSync(new URL("../zk/fixtures/selftest/proof.json", import.meta.url), "utf8");
  const p = JSON.parse(printed);
  const v = scValToNative(alarmVal("ab".repeat(32), 5, 9, p.features, printed));
  assert.deepEqual([v.from, v.to, v.features.map(Number)], [5, 9, p.features]);
  for (const k of ["a", "b", "c"]) assert.equal(Buffer.from(v.proof[k]).toString("hex"), p[k]);
});

test("a burst of snapshots right after an attack can't hide the calm one before it", () => {
  assert.deepEqual(baselines([106, 105, 104, 103, 102, 101, 90, 60]), [106, 105, 104, 103, 102, 101, 90]);
  assert.deepEqual(baselines([500, 100]), [500, 100], "always the one before, however old");
  assert.deepEqual(baselines([]), []);
});
