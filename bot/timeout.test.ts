import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as h from "../sdk/hatch.ts";

test("a server that never replies fails in ~10 s instead of freezing the watcher", { timeout: 20_000 }, async (t) => {
  const silent = http.createServer(() => {});
  await new Promise<void>((ok) => silent.listen(0, "127.0.0.1", ok));
  const host = `127.0.0.1:${(silent.address() as AddressInfo).port}`;
  // the SDK only accepts https, so send its calls to the plain local server
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => real(String(url).replace("https:", "http:"), init);
  t.after(() => {
    globalThis.fetch = real;
    silent.closeAllConnections();
    silent.close();
  });
  await Promise.all([
    assert.rejects(h.server({ ...h.TESTNET, rpcUrl: `https://${host}` }).getLatestLedger(), /timeout|timed out|aborted/i),
    h.watchersAt(`https://${host}`, "C", [1]).then((seen) => assert.equal(seen.size, 0)),
  ]);
});
