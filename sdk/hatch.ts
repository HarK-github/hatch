// Hatch client SDK: build orders, sign the standing-order auth entry, read orders,
// and fire them. Shared by the keeper (Node) and the web app (browser).
import {
  Address,
  authorizeInvocation,
  authorizeEntry,
  contract,
  Keypair,
  nativeToScVal,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

export type Net = { rpcUrl: string; passphrase: string; hatch: string };

export const TESTNET = {
  rpcUrl: "https://soroban-testnet.stellar.org",
  passphrase: "Test SDF Network ; September 2015",
};

// SDF does not host a free mainnet RPC; operators should supply their own via HATCH_RPC / VITE_MAINNET_RPC.
export const MAINNET = {
  rpcUrl: "https://rpc.lightsail.network/",
  passphrase: "Public Global Stellar Network ; September 2015",
};

// ---------- ScVal builders (match the Rust contracttypes) ----------

export type AssetRef = { stellar: string } | { other: string };
export type Alarm =
  | { kind: "OracleJump"; oracle: string; asset: AssetRef; maxBps: number }
  | { kind: "CodeChanged"; contract: string; wasmHex: string }
  | { kind: "PoolStatus"; pool: string; minStatus: number }
  | { kind: "Utilization"; pool: string; asset: string; maxBps: number }
  | { kind: "AmmLoss"; amm: string; maxBps: number }
  | { kind: "RegistryAlarm"; registry: string; protocol: string };

export type Order = {
  owner: string;
  target: string;
  func: string;
  args: xdr.ScVal[];
  alarms: Alarm[];
  anyOf: boolean;
  minOut: { token: string; amount: bigint }[];
  tipToken: string;
  tip: bigint;
  validUntil: number;
};

export const sym = (s: string) => xdr.ScVal.scvSymbol(s);
export const addr = (a: string) => new Address(a).toScVal();
export const u32 = (n: number) => xdr.ScVal.scvU32(n);
export const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
export const vec = (v: xdr.ScVal[]) => xdr.ScVal.scvVec(v);
export const bytes = (b: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(b));
/** A contracttype struct: a map with symbol keys sorted by name. */
export const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k] })),
  );

export function assetVal(a: AssetRef): xdr.ScVal {
  return "stellar" in a ? vec([sym("Stellar"), addr(a.stellar)]) : vec([sym("Other"), sym(a.other)]);
}

export function alarmVal(a: Alarm): xdr.ScVal {
  switch (a.kind) {
    case "OracleJump":
      return vec([sym(a.kind), addr(a.oracle), assetVal(a.asset), u32(a.maxBps)]);
    case "CodeChanged":
      return vec([sym(a.kind), addr(a.contract), bytes(Buffer.from(a.wasmHex, "hex"))]);
    case "PoolStatus":
      return vec([sym(a.kind), addr(a.pool), u32(a.minStatus)]);
    case "Utilization":
      return vec([sym(a.kind), addr(a.pool), addr(a.asset), u32(a.maxBps)]);
    case "AmmLoss":
      return vec([sym(a.kind), addr(a.amm), u32(a.maxBps), vec([])]); // baseline filled on-chain by arm
    case "RegistryAlarm":
      return vec([sym(a.kind), addr(a.registry), sym(a.protocol)]);
  }
}

export function orderVal(o: Order): xdr.ScVal {
  return struct({
    owner: addr(o.owner),
    target: addr(o.target),
    func: sym(o.func),
    args: vec(o.args),
    alarms: vec(o.alarms.map(alarmVal)),
    any_of: xdr.ScVal.scvBool(o.anyOf),
    min_out: vec(o.minOut.map((m) => struct({ token: addr(m.token), amount: i128(m.amount) }))),
    tip_token: addr(o.tipToken),
    tip: i128(o.tip),
    valid_until: u32(o.validUntil),
  });
}

// ---------- protocol exits ----------

export const I128_MAX = (1n << 127n) - 1n;

/** Blend V2 `submit(owner, owner, owner, [request])`. Request types: 1 withdraw, 3 withdraw collateral. */
export function blendExit(pool: string, owner: string, asset: string, amount: bigint, requestType = 1) {
  const req = struct({ address: addr(asset), amount: i128(amount), request_type: u32(requestType) });
  return { target: pool, func: "submit", args: [addr(owner), addr(owner), addr(owner), vec([req])] };
}

/** Comet `exit_pool(lp_amount, min_amounts_out, owner)`. */
export function cometExit(amm: string, owner: string, lp: bigint, nTokens: number) {
  return {
    target: amm,
    func: "exit_pool",
    args: [i128(lp), vec(Array.from({ length: nTokens }, () => i128(0n))), addr(owner)],
  };
}

// ---------- the standing-order signature ----------

const fn = (contractId: string, name: string, args: xdr.ScVal[]) =>
  xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
    new xdr.InvokeContractArgs({
      contractAddress: new Address(contractId).toScAddress(),
      functionName: name,
      args,
    }),
  );

/** The exact tree the owner approves: hatch.trigger(id) → target.func(args). */
export function orderInvocation(hatch: string, id: Uint8Array, o: Pick<Order, "target" | "func" | "args">) {
  return new xdr.SorobanAuthorizedInvocation({
    function: fn(hatch, "trigger", [bytes(id)]),
    subInvocations: [new xdr.SorobanAuthorizedInvocation({ function: fn(o.target, o.func, o.args), subInvocations: [] })],
  });
}

/** Signs with a Keypair, or with a wallet callback (preimage → signature). */
export type Signer = Keypair | ((preimage: xdr.HashIdPreimage, payload: Uint8Array) => Promise<Uint8Array>);

/** `authV2` = CAP-71 address-bound credentials; pass false for wallets that only know the legacy preimage. */
export async function signOrder(
  net: Net,
  id: Uint8Array,
  o: Order,
  signer: Signer,
  authV2 = true,
): Promise<xdr.SorobanAuthorizationEntry> {
  return authorizeInvocation({
    signer: signer as any,
    validUntilLedgerSeq: o.validUntil,
    invocation: orderInvocation(net.hatch, id, o),
    networkPassphrase: net.passphrase,
    publicKey: o.owner,
    authV2,
  });
}

export const randomId = () => crypto.getRandomValues(new Uint8Array(32));

// ---------- transactions ----------

/** A server that accepts a call but never replies must fail, or a watcher waits on it forever. */
const TIMEOUT_MS = 10_000;
export const server = (net: Net) => new rpc.Server(net.rpcUrl, { timeout: TIMEOUT_MS });

/** Build, simulate and assemble an invocation from `source`. Throws the simulation error. */
export async function prepare(
  net: Net,
  source: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  auth?: xdr.SorobanAuthorizationEntry[],
) {
  const s = server(net);
  const account = await s.getAccount(source);
  const op = Operation.invokeHostFunction({
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName: method, args }),
    ),
    auth: auth ?? [],
  });
  const tx = new TransactionBuilder(account, { fee: "1000000", networkPassphrase: net.passphrase })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const sim = await s.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  await writablePoolLog(s, sim);
  return { tx: rpc.assembleTransaction(tx, sim).build(), sim };
}

/** Hatch's pool log only *reads* a pool's snapshot slots when the last snapshot is from the
 *  simulated ledger, then *writes* them if the tx lands a ledger later: a write outside the
 *  footprint, which traps. Mark those slots writable, with room and fee for the write. */
const isPoolLog = (k: any) => {
  if (k.switch?.().name !== "contractData" && k.type?.name !== "contractData" && !k.contractData) return false;
  const cd = typeof k.contractData === "function" ? k.contractData() : k.contractData;
  try {
    const n = scValToNative(cd.key);
    return Array.isArray(n) && (n[0] === "Fast" || n[0] === "Slow");
  } catch {
    return false;
  }
};
export async function writablePoolLog(s: rpc.Server, sim: rpc.Api.SimulateTransactionSuccessResponse) {
  const d: any = sim.transactionData;
  const ro: xdr.LedgerKey[] = d.getReadOnly();
  const up = ro.filter(isPoolLog);
  if (!up.length) return;
  const { entries } = await s.getLedgerEntries(...up);
  const bytes = entries.reduce((n, e) => n + e.val.toXDR().length + 200, 0);
  const r = d.build().resources;
  d.setReadOnly(ro.filter((k) => !isPoolLog(k)));
  d.setReadWrite([...d.getReadWrite(), ...up]);
  // the write also costs CPU the simulation never measured (storing a snapshot ~ a few 100k)
  d.setResources(r.instructions + 2_000_000, r.diskReadBytes, r.writeBytes + bytes);
  // shortcut: a generous flat fee for the extra write (unused fee is refunded); compute it if fees matter
  const extra = BigInt(bytes) * 100n + 1_000_000n;
  d.setResourceFee(BigInt(d.build().resourceFee) + extra);
  sim.minResourceFee = String(BigInt(sim.minResourceFee) + extra);
}

export async function send(net: Net, signed: { toXDR(): string } & any) {
  const s = server(net);
  const res = await s.sendTransaction(signed);
  if (res.status === "ERROR") throw new Error("send failed: " + JSON.stringify(res.errorResult?.toXDR("base64")));
  for (let i = 0; i < 60; i++) {
    const r = await s.getTransaction(res.hash);
    if (r.status === "SUCCESS") return { hash: res.hash, ledger: r.ledger, result: r.returnValue };
    if (r.status === "FAILED") throw new Error("tx failed: " + res.hash);
    await new Promise((ok) => setTimeout(ok, 1000));
  }
  throw new Error("tx not confirmed: " + res.hash);
}

/** Read-only call via simulation. */
export async function read(net: Net, source: string, contractId: string, method: string, args: xdr.ScVal[]) {
  const { sim } = await prepare(net, source, contractId, method, args);
  return scValToNative((sim as rpc.Api.SimulateTransactionSuccessResponse).result!.retval);
}

// ---------- hatch calls ----------

export const armArgs = (id: Uint8Array, o: Order, entry: xdr.SorobanAuthorizationEntry) => [
  bytes(id),
  orderVal(o),
  bytes(entry.toXDR()),
];

export type Entry = { order: any; auth: Buffer; state: number };

export async function getEntry(net: Net, source: string, id: Uint8Array): Promise<Entry> {
  return read(net, source, net.hatch, "get", [bytes(id)]);
}

export async function check(net: Net, source: string, id: Uint8Array): Promise<boolean[]> {
  return read(net, source, net.hatch, "check", [bytes(id)]);
}

/** Build the keeper's trigger tx with the owner's stored entry. Throws if it would revert. */
export async function prepareTrigger(net: Net, keeper: string, id: Uint8Array, authXdr: Buffer) {
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(authXdr);
  const { tx, sim } = await prepare(net, keeper, net.hatch, "trigger", [bytes(id), addr(keeper)], [entry]);
  // assembleTransaction must keep the owner's signed entry, not a simulated one
  const op = tx.operations[0] as any;
  if (op.auth?.[0]?.toXDR("base64") !== entry.toXDR("base64")) throw new Error("signed entry was replaced");
  return { tx, sim };
}

export const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
export const unhex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
export { contract };

/** sha256 of the Wasm a contract runs now (for CodeChanged alarms and guard pins). */
export async function wasmHash(net: Net, contractId: string): Promise<string> {
  const wasm = await server(net).getContractWasmByContractId(contractId);
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", wasm)));
}

/** Every event from `startLedger` to now. One RPC call scans only ~10k ledgers, so follow the cursor to the end. */
export async function eventsSince(net: Net, startLedger: number, filters: rpc.Api.EventFilter[]): Promise<rpc.Api.EventResponse[]> {
  const out: rpc.Api.EventResponse[] = [];
  let cursor: string | undefined;
  for (;;) {
    const r: any = await server(net).getEvents((cursor ? { filters, cursor, limit: 1000 } : { filters, startLedger, limit: 1000 }) as any);
    out.push(...r.events);
    if (!r.cursor || r.cursor === cursor || (r.events.length < 1000 && Number(BigInt(r.cursor.split("-")[0]) >> 32n) >= r.latestLedger - 1)) return out;
    cursor = r.cursor;
  }
}

/** Is this alarm true right now? Mirrors hatch_evac's on-chain check, so the app can
 *  warn before arming an order that would fire at once. AmmLoss is always false
 *  here: its baseline is taken when the order is armed. */
export async function alarmNow(net: Net, source: string, a: Alarm): Promise<boolean> {
  try {
    switch (a.kind) {
      case "OracleJump": {
        const p = await read(net, source, a.oracle, "prices", [assetVal(a.asset), u32(2)]);
        if (!p || p.length < 2) return false;
        const [x, y] = [BigInt(p[0].price), BigInt(p[1].price)];
        const lo = x < y ? x : y;
        const d = x > y ? x - y : y - x;
        return lo > 0n && d * 10_000n > lo * BigInt(a.maxBps);
      }
      case "CodeChanged":
        return !!a.wasmHex && (await wasmHash(net, a.contract)) !== a.wasmHex;
      case "PoolStatus":
        return (await read(net, source, a.pool, "get_config", [])).status >= a.minStatus;
      case "Utilization": {
        const r = (await read(net, source, a.pool, "get_reserve", [addr(a.asset)])).data;
        const s = (BigInt(r.b_supply) * BigInt(r.b_rate)) / 1_000_000_000_000n;
        const b = (BigInt(r.d_supply) * BigInt(r.d_rate)) / 1_000_000_000_000n;
        return s > 0n && b * 10_000n > s * BigInt(a.maxBps);
      }
      case "AmmLoss":
        return false;
      case "RegistryAlarm":
        return (await read(net, source, a.registry, "status", [sym(a.protocol)])) >= 2;
    }
  } catch {
    return false; // like the contract: a failing source counts as false
  }
}

// ---------- vaults and pools ----------

/** Why a vault exited, by the contract's Reason number. */
export const EXIT_REASONS: Record<number, string> = {
  1: "the pool was frozen by its admin or by Blend's safety system",
  2: "a price in the pool jumped by your limit or more between two checks",
  3: "the value of each share in the pool went down (a loss was written off)",
  4: "the pool's code was changed after you went in",
  5: "the AI watcher saw an attack pattern and proved it on-chain",
  6: "finishing an exit that started earlier",
  7: "you asked to take everything out",
  8: "the pool priced your dollar coin 2% or more away from $1",
};

export const LEDGERS_PER_YEAR = 6_307_200;
export const LEDGERS_PER_HOUR = 720;

/** Value-per-share growth over the longest window the memory contract has, as a yearly rate. */
export async function earnedRate(net: Net, source: string, memory: string, pool: string, asset: string): Promise<{ bps: number | null; hours: number }> {
  for (const hours of [72, 24, 6, 2, 1]) {
    const g = await read(net, source, memory, "growth", [addr(pool), addr(asset), u32(hours * LEDGERS_PER_HOUR)]).catch(() => null);
    if (g) {
      const start = Number(g.b_rate_start);
      const span = g.to_ledger - g.from_ledger;
      if (start > 0 && span > 0) return { bps: ((Number(g.b_rate_end) - start) / start) * 10_000 * (LEDGERS_PER_YEAR / span), hours: span / LEDGERS_PER_HOUR };
    }
  }
  return { bps: null, hours: 0 };
}

// ---------- who is watching ----------

/** Accounts that sent a direct `poke` to the pool log at these ledgers (Horizon), with the
 *  newest ledger each was seen at. A poke has no event, so Horizon's operations are the record.
 *  shortcut: reads the first 200 operations of each ledger; page if testnet ledgers get busier. */
export async function watchersAt(horizonUrl: string, memory: string, ledgers: number[]): Promise<Map<string, number>> {
  const seen = new Map<string, number>();
  const uniq = [...new Set(ledgers)].filter((l) => l > 0);
  await Promise.all(
    uniq.map(async (l) => {
      const j: any = await fetch(`${horizonUrl}/ledgers/${l}/operations?limit=200`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (!j) return;
      for (const op of j._embedded?.records ?? []) {
        if (op.type !== "invoke_host_function" || !op.transaction_successful) continue;
        try {
          const [c, fn] = (op.parameters ?? []).slice(0, 2).map((p: any) => scValToNative(xdr.ScVal.fromXDR(p.value, "base64")));
          if (c === memory && fn === "poke") seen.set(op.source_account, Math.max(seen.get(op.source_account) ?? 0, l));
        } catch {
          /* not a contract call we can read */
        }
      }
    }),
  );
  return seen;
}

/** Ledgers worth checking for pokes: each pool's latest snapshot and its last few hourly ones. */
export async function pokeLedgers(net: Net, source: string, memory: string, pools: string[], hours = 6): Promise<number[]> {
  const out: number[] = [];
  await Promise.all(
    pools.map(async (p) => {
      const [latest, hist] = await Promise.all([
        read(net, source, memory, "latest", [addr(p)]).catch(() => null),
        read(net, source, memory, "history", [addr(p)]).catch(() => []),
      ]);
      if (latest?.ledger) out.push(Number(latest.ledger));
      for (const s of (hist as any[]).slice(-hours)) out.push(Number(s.ledger));
    }),
  );
  return out;
}

// ---------- hatch_shield: exits for OpenZeppelin smart wallets ----------

/** stellar-accounts AuthPayload with no signers: the shield rule's policy is the authorization. */
export function policyOnlyAuth(ruleId: number) {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("context_rule_ids"), val: xdr.ScVal.scvVec([xdr.ScVal.scvU32(ruleId)]) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("signers"), val: xdr.ScVal.scvMap([]) }),
  ]);
}

/** `pool.submit(wallet, wallet, wallet, reqs)` sent by `source`, authorized by the wallet's
 *  shield rule (the guard must be armed first). Returns the assembled, unsigned tx. */
export async function prepareShieldExit(net: Net, source: string, pool: string, wallet: string, ruleId: number, reqs: xdr.ScVal[]) {
  const w = addr(wallet);
  const args = [w, w, w, xdr.ScVal.scvVec(reqs)];
  return prepareWithWalletAuth(net, source, pool, "submit", args, wallet, async () => ({ signatureScVal: policyOnlyAuth(ruleId) }), [])
}

const countNodes = (inv: any): number => 1 + (inv.subInvocations ?? []).reduce((n: number, s: any) => n + countNodes(s), 0);

/** Record the authorization a call needs, sign `wallet`'s part with `sign` (and add `extra`
 *  entries), then simulate again so the wallet's check is paid for. */
async function prepareWithWalletAuth(
  net: Net,
  source: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  wallet: string,
  sign: (payload: Uint8Array, nodes: number) => Promise<{ signatureScVal: xdr.ScVal }>,
  extra: xdr.SorobanAuthorizationEntry[] | ((payload: Uint8Array, nodes: number) => xdr.SorobanAuthorizationEntry[]),
) {
  const rec = await prepare(net, source, contractId, method, args);
  const until = (await server(net).getLatestLedger()).sequence + 60;
  const auth: xdr.SorobanAuthorizationEntry[] = [];
  for (const a of (rec.sim.result?.auth ?? []) as any[]) {
    const c = a.credentials?.addressV2 ?? a.credentials?.address;
    if (!c || Address.fromScAddress(c.address).toString() !== wallet) {
      auth.push(a);
      continue;
    }
    const nodes = countNodes(a.rootInvocation);
    let paid: Uint8Array = new Uint8Array();
    auth.push(
      await authorizeEntry(a, (async (_pre: unknown, payload: Uint8Array) => ((paid = payload), sign(payload, nodes))) as any, until, net.passphrase, wallet),
    );
    auth.push(...(typeof extra === "function" ? extra(paid, nodes) : extra));
  }
  return (await prepare(net, source, contractId, method, args, auth)).tx;
}

/** A call that needs `wallet` (an OpenZeppelin smart wallet) to authorize, approved by its
 *  owner key (a Delegated signer on rule `ruleId`) who is also the transaction source.
 *  Returns the assembled tx; the caller signs it with the owner key. */
export async function prepareAsWallet(net: Net, owner: string, wallet: string, contractId: string, method: string, args: xdr.ScVal[], ruleId = 0) {
  const ids = (n: number) => xdr.ScVal.scvVec(Array.from({ length: n }, () => xdr.ScVal.scvU32(ruleId)));
  const signer = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Delegated"), addr(owner)]);
  return prepareWithWalletAuth(
    net,
    owner,
    contractId,
    method,
    args,
    wallet,
    async (_payload, n) => ({
      signatureScVal: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("context_rule_ids"), val: ids(n) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("signers"), val: xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: signer, val: xdr.ScVal.scvBytes(Buffer.alloc(0)) })]) }),
      ]),
    }),
    // the wallet asks its owner: require_auth_for_args((AuthDigestPreimage,)), covered by the tx source
    (payload, n) => [
      new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
            new xdr.InvokeContractArgs({
              contractAddress: new Address(wallet).toScAddress(),
              functionName: "__check_auth",
              args: [
                xdr.ScVal.scvMap([
                  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("account"), val: addr(wallet) }),
                  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("context_rule_ids"), val: ids(n) }),
                  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("signature_payload"), val: xdr.ScVal.scvBytes(Buffer.from(payload)) }),
                ]),
              ],
            }),
          ),
          subInvocations: [],
        }),
      }),
    ],
  );
}
