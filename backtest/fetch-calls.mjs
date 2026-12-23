// Collects every successful contract call to the watched contracts in a ledger range
// from SDF's mainnet Horizon, with the exact XDR arguments, for the replay test.
// usage: node backtest/fetch-calls.mjs <from> <to> <out.json> <contract>...
import { writeFileSync } from "node:fs";
import { xdr, scValToNative } from "@stellar/stellar-sdk";

const [from, to, out, ...watch] = process.argv.slice(2);
const calls = [];
const ledgers = {};
for (let L = Number(from); L <= Number(to); L++) {
  const lj = await (await fetch(`https://horizon.stellar.org/ledgers/${L}`)).json();
  ledgers[L] = Math.floor(Date.parse(lj.closed_at) / 1000);
  let url = `https://horizon.stellar.org/ledgers/${L}/operations?limit=200&join=transactions`;
  while (url) {
    const j = await (await fetch(url)).json();
    const recs = j._embedded.records;
    for (const o of recs) {
      if (o.type !== "invoke_host_function" || !o.transaction_successful || (o.parameters?.length ?? 0) < 2) continue;
      const contract = scValToNative(xdr.ScVal.fromXDR(o.parameters[0].value, "base64"));
      if (!watch.includes(contract)) continue;
      calls.push({
        ledger: L,
        timestamp: ledgers[L],
        tx: o.transaction_hash,
        source: o.source_account,
        contract,
        fn: scValToNative(xdr.ScVal.fromXDR(o.parameters[1].value, "base64")),
        args: o.parameters.slice(2).map((p) => p.value), // base64 ScVal
      });
    }
    url = recs.length === 200 ? j._links.next.href : null;
  }
}
writeFileSync(out, JSON.stringify({ from: Number(from), to: Number(to), ledgers, calls }, null, 1) + "\n");
console.log(`${calls.length} calls in ${Number(to) - Number(from) + 1} ledgers`);
for (const c of calls) console.log(c.ledger, c.contract.slice(0, 6), c.fn, c.source.slice(0, 6), c.tx.slice(0, 10));
