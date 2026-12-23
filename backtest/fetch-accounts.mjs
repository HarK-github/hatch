// Fetches the account and trustline entries of every caller in the replay from a
// mainnet RPC (today's state), because `stellar snapshot create` 30.1.0 writes only
// contract data. Output: base64 LedgerEntry XDR, loaded by the replay test.
// usage: node backtest/fetch-accounts.mjs <rpc-url> <USTRY issuer> [depositor accounts...]
import { readFileSync, writeFileSync } from "node:fs";
import { rpc, xdr, Keypair, Asset } from "@stellar/stellar-sdk";

const dir = new URL("./", import.meta.url);
const calls = JSON.parse(readFileSync(new URL("yieldblox-calls.json", dir), "utf8"));
const server = new rpc.Server(process.argv[2]);
// callers in the replay, plus the depositors the test picks (extra args)
const accounts = [...new Set([...calls.calls.map((c) => c.source), ...process.argv.slice(4)])];
// the pool's classic assets: issuer and code read from each SAC's name()
const sacs = { USDC: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN" };
const ustryIssuer = process.argv[3];
const assets = [new Asset("USDC", sacs.USDC), ...(ustryIssuer ? [new Asset("USTRY", ustryIssuer)] : [])];
const keys = [];
for (const a of accounts) {
  const id = Keypair.fromPublicKey(a).xdrPublicKey();
  keys.push(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: id })));
  for (const as of assets)
    keys.push(xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: id, asset: as.toTrustLineXDRObject() })));
}
const r = await server.getLedgerEntries(...keys);
const out = r.entries.map((e) => {
  const entry = new xdr.LedgerEntry({ lastModifiedLedgerSeq: 0, data: e.val, ext: xdr.LedgerEntryExt.v0() });
  return entry.toXDR("base64");
});
for (const e of r.entries) console.log(e.key.toXDR("base64").slice(0, 24), "found");
writeFileSync(new URL("yieldblox-accounts.json", dir), JSON.stringify({ source: "mainnet RPC, current state", fetched: new Date().toISOString(), entries: out }, null, 1) + "\n");
console.log(`${out.length} of ${keys.length} entries`);
