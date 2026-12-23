//! Backtest: Hatch on the real YieldBlox attack (mainnet, Feb 22 2026).
//!
//! Loads mainnet state at checkpoint ledger 61,340,287 (built from Stellar's history
//! archive by `backtest/snapshot.sh`), arms an order for a real XLM supplier with
//! the app's default alarms, then replays every real call to the pool and its price
//! feeds, ledger by ledger, exactly as Horizon recorded them. After each ledger it
//! runs the keeper's logic: if `check` is true, fire.
//!
//! Skipped (with a note) when the snapshot file is absent.
use crate::fixture::evac::{self, Alarm, MinOut, Order};
use crate::fixture::pool;
use soroban_sdk::{
    testutils::{BytesN as _, Ledger},
    vec,
    xdr::{LedgerEntry, LedgerEntryData, LedgerKey, LedgerKeyAccount, LedgerKeyTrustLine, Limits, ReadXdr, ScVal},
    Address, Bytes, BytesN, Env, String, Symbol, TryFromVal, Val, Vec,
};

/// The pool oracle adapter's view of each underlying feed (its `oracles()`).
#[soroban_sdk::contracttype]
#[derive(Clone)]
pub struct OracleConfig {
    pub address: Address,
    pub decimals: u32,
    pub index: u32,
    pub resolution: u32,
}

/// SEP-40 price record (Reflector and the pool's adapter).
#[soroban_sdk::contracttype]
#[derive(Clone)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

const DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../backtest/");

fn s(v: &serde_json::Value) -> &str {
    v.as_str().unwrap()
}

/// Mainnet state at the snapshot, with the code its contracts run; None if the
/// snapshot file is absent.
fn load() -> Option<(Env, serde_json::Value, serde_json::Value)> {
    let snap = format!("{DIR}yieldblox-61340287.json");
    if !std::path::Path::new(&snap).exists() {
        println!("skipped: {snap} not found (run backtest/snapshot.sh)");
        return None;
    }
    let meta: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(format!("{DIR}yieldblox-meta.json")).unwrap()).unwrap();
    let calls: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(format!("{DIR}yieldblox-calls.json")).unwrap()).unwrap();

    // The archive state is from protocol 25; this SDK host runs 30, so raise the
    // number (the contracts and their state are unchanged). `stellar snapshot create`
    // 30.1.0 writes only contract data, so the callers' accounts and trustlines come
    // from a mainnet RPC (backtest/fetch-accounts.mjs): the borrowers only receive
    // tokens, so these entries just have to exist.
    let mut ledger = soroban_ledger_snapshot::LedgerSnapshot::read_file(&snap).unwrap();
    ledger.protocol_version = 30;
    let extra: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(format!("{DIR}yieldblox-accounts.json")).unwrap()).unwrap();
    for b in extra["entries"].as_array().unwrap() {
        let entry = LedgerEntry::from_xdr_base64(s(b), Limits::none()).unwrap();
        let key = match &entry.data {
            LedgerEntryData::Account(a) => LedgerKey::Account(LedgerKeyAccount { account_id: a.account_id.clone() }),
            LedgerEntryData::Trustline(t) => LedgerKey::Trustline(LedgerKeyTrustLine { account_id: t.account_id.clone(), asset: t.asset.clone() }),
            _ => panic!("unexpected entry"),
        };
        ledger.ledger_entries.push((Box::new(key), (Box::new(entry), None)));
    }
    let env = Env::from_ledger_snapshot(ledger);
    env.cost_estimate().budget().reset_unlimited();
    env.mock_all_auths_allowing_non_root_auth();
    // `stellar snapshot create` writes contract data but not Wasm code: install the code
    // the snapshot's contracts run. Each upload is keyed by its sha256, so a wrong file
    // could not stand in for the real one.
    for file in [
        format!("{DIR}../contracts/tests/wasm/pool.wasm"),     // a41fc53d… Blend V2 pool
        format!("{DIR}../contracts/tests/wasm/backstop.wasm"), // c1f4502a… Blend V2 backstop
        format!("{DIR}wasm/df88820e231ad8f3027871e5dd3cf45491d7b7735e785731466bfc2946008608.wasm"), // Reflector
        format!("{DIR}wasm/8cf43882ff2e6757bef1900973ab26efb1b42b832a640a320a9b881fa501cf76.wasm"), // pool oracle adapter
    ] {
        env.deployer().upload_contract_wasm(Bytes::from_slice(&env, &std::fs::read(&file).unwrap()));
    }
    Some((env, meta, calls))
}

#[test]
fn yieldblox_replay() {
    let Some((env, meta, calls)) = load() else { return };
    let a = |k: &str| Address::from_str(&env, s(&meta[k]));
    let (pool_id, xlm) = (a("pool"), a("xlm"));
    let pool = pool::Client::new(&env, &pool_id);
    // Bob and Alice are real depositors: the two largest XLM depositors with no debt.
    // Bob arms Hatch; Alice doesn't.
    let ranked = xlm_depositors(&env, &pool, &xlm);
    let (bob, alice) = (ranked[0].1.clone(), ranked[1].1.clone());
    for (amt, who) in ranked.iter().take(5) {
        println!("depositor {} {} XLM", who.to_string(), fmt(*amt));
    }
    // The attacker's USTRY balance before its two deposits isn't in our data (its
    // trustline is today's, now empty): credit exactly what those calls deposit.
    let attacker = a("attacker");
    soroban_sdk::token::StellarAssetClient::new(&env, &a("ustry")).mint(&attacker, &(130_032_374_199 + 1_400_000_000_000));
    let hatch = env.register(crate::fixture::evac::WASM, ());
    let hatch = evac::Client::new(&env, &hatch);

    // The app's default alarms for an XLM deposit (sdk/plugins.ts, blend alarmHints):
    // a > 50% one-round jump on every other reserve, read on the raw feeds behind the
    // pool's oracle adapter (its `oracles()`); pool on-ice; XLM utilization > 90%.
    let oracle = pool.get_config().oracle;
    let feeds: Vec<OracleConfig> = env.invoke_contract(&oracle, &Symbol::new(&env, "oracles"), Vec::new(&env));
    let mut alarms: Vec<Alarm> = Vec::new(&env);
    let mut labels: std::vec::Vec<std::string::String> = std::vec::Vec::new();
    for asset in pool.get_reserve_list().iter().filter(|r| *r != xlm) {
        for feed in feeds.iter() {
            alarms.push_back(Alarm::OracleJump(feed.address.clone(), evac::Asset::Stellar(asset.clone()), 5_000));
            labels.push(format!("OracleJump {} on {}", short(&asset), short(&feed.address)));
        }
    }
    alarms.push_back(Alarm::PoolStatus(pool_id.clone(), 2));
    labels.push("PoolStatus >= on-ice".into());
    alarms.push_back(Alarm::Utilization(pool_id.clone(), xlm.clone(), 9_000));
    labels.push("Utilization XLM > 90%".into());

    let (sup, col) = position(&pool, &bob, &xlm);
    let supplied = sup + col;
    let order = Order {
        owner: bob.clone(),
        target: pool_id.clone(),
        func: Symbol::new(&env, "submit"),
        args: vec![
            &env,
            soroban_sdk::IntoVal::into_val(&bob, &env),
            soroban_sdk::IntoVal::into_val(&bob, &env),
            soroban_sdk::IntoVal::into_val(&bob, &env),
            soroban_sdk::IntoVal::into_val(&exit_requests(&env, &xlm, sup, col), &env),
        ],
        alarms,
        any_of: true,
        min_out: vec![&env, MinOut { token: xlm.clone(), amount: supplied * 99 / 100 }],
        tip_token: xlm.clone(),
        tip: 0,
        valid_until: env.ledger().sequence() + 17_280,
    };
    let id = BytesN::<32>::random(&env);
    hatch.arm(&id, &order, &Bytes::new(&env));

    // Carol (third-largest) watches only the pool's own oracle adapter, to time that watch point.
    let carol = ranked[2].1.clone();
    let (c_sup, c_col) = position(&pool, &carol, &xlm);
    let mut c_alarms: Vec<Alarm> = Vec::new(&env);
    for asset in pool.get_reserve_list().iter().filter(|r| *r != xlm) {
        c_alarms.push_back(Alarm::OracleJump(oracle.clone(), evac::Asset::Stellar(asset.clone()), 5_000));
    }
    let mut c_order = order.clone();
    c_order.owner = carol.clone();
    c_order.alarms = c_alarms;
    c_order.args = vec![
        &env,
        soroban_sdk::IntoVal::into_val(&carol, &env),
        soroban_sdk::IntoVal::into_val(&carol, &env),
        soroban_sdk::IntoVal::into_val(&carol, &env),
        soroban_sdk::IntoVal::into_val(&exit_requests(&env, &xlm, c_sup, c_col), &env),
    ];
    c_order.min_out = vec![&env, MinOut { token: xlm.clone(), amount: (c_sup + c_col) * 99 / 100 }];
    let c_id = BytesN::<32>::random(&env);
    hatch.arm(&c_id, &c_order, &Bytes::new(&env));
    let mut carol_fired: Option<u32> = None;
    let quiet = hatch.check(&id);
    assert!(quiet.iter().all(|t| !t), "an alarm was already true before the attack");
    println!("snapshot ledger {}: Bob {} supplies {} XLM; {} alarms armed, all quiet", env.ledger().sequence(), short(&bob), fmt(supplied), quiet.len());

    let xlm_token = soroban_sdk::token::TokenClient::new(&env, &xlm);
    let before = xlm_token.balance(&bob);
    let mut fired_at: Option<u32> = None;

    // A per-step trace for the app's attack replay view (backtest/yieldblox-trace.json).
    let (usdc, ustry) = (a("usdc"), a("ustry"));
    let raw_feed = feeds.get(0).unwrap().address;
    let sym = |x: &Address| if *x == xlm { "XLM".to_string() } else if *x == usdc { "USDC".to_string() } else if *x == ustry { "USTRY".to_string() } else { short(x) };
    let price_on = |feed: &Address| -> Option<f64> {
        let dec: u32 = env.try_invoke_contract::<u32, soroban_sdk::Error>(feed, &Symbol::new(&env, "decimals"), Vec::new(&env)).ok()?.ok()?;
        let args = vec![&env, soroban_sdk::IntoVal::into_val(&evac::Asset::Stellar(ustry.clone()), &env)];
        let p: Option<PriceData> = env.try_invoke_contract::<Option<PriceData>, soroban_sdk::Error>(feed, &Symbol::new(&env, "lastprice"), args).ok()?.ok()?;
        p.map(|p| p.price as f64 / 10f64.powi(dec as i32))
    };
    let reserve = |asset: &Address| {
        let d = pool.get_reserve(asset).data;
        serde_json::json!({
            "supplied": (d.b_supply * d.b_rate / 1_000_000_000_000) as f64 / 1e7,
            "borrowed": (d.d_supply * d.d_rate / 1_000_000_000_000) as f64 / 1e7,
        })
    };
    let point = |ledger: u32, kind: &str, label: std::string::String| {
        let (bs, bc) = position(&pool, &bob, &xlm);
        let (as_, ac) = position(&pool, &alice, &xlm);
        serde_json::json!({
            "ledger": ledger, "kind": kind, "label": label,
            "price_raw": price_on(&raw_feed), "price_pool": price_on(&oracle),
            "xlm": reserve(&xlm), "usdc": reserve(&usdc),
            "bob_in_pool": (bs + bc) as f64 / 1e7, "bob_wallet": (xlm_token.balance(&bob) - before) as f64 / 1e7,
            "alice_in_pool": (as_ + ac) as f64 / 1e7,
        })
    };
    let mut trace: std::vec::Vec<serde_json::Value> = std::vec::Vec::new();
    trace.push(point(env.ledger().sequence(), "start", "Bob arms Hatch. Alice doesn't. All alarms quiet.".into()));
    let mut by_ledger: std::collections::BTreeMap<u32, std::vec::Vec<&serde_json::Value>> = Default::default();
    for c in calls["calls"].as_array().unwrap() {
        by_ledger.entry(c["ledger"].as_u64().unwrap() as u32).or_default().push(c);
    }
    for (ledger, list) in by_ledger {
        let ts = calls["ledgers"][ledger.to_string()].as_u64().unwrap();
        env.ledger().with_mut(|l| {
            l.sequence_number = ledger;
            l.timestamp = ts;
        });
        for c in list {
            let args: Vec<Val> = Vec::from_iter(
                &env,
                c["args"].as_array().unwrap().iter().map(|b| {
                    let sc = ScVal::from_xdr_base64(s(b), Limits::none()).unwrap();
                    Val::try_from_val(&env, &sc).unwrap()
                }),
            );
            let target = Address::from_str(&env, s(&c["contract"]));
            let reqs: Option<Vec<pool::Request>> = if c["fn"] == "submit" { Vec::<pool::Request>::try_from_val(&env, &args.get(3).unwrap()).ok() } else { None };
            let r = env.try_invoke_contract::<Val, soroban_sdk::Error>(&target, &Symbol::new(&env, s(&c["fn"])), args);
            let who = if s(&c["source"]) == s(&meta["attacker"]) { "Attacker" } else { "Another user" };
            let (kind, mut label) = match s(&c["fn"]) {
                "set_price" => ("price", format!("Reflector price round ({})", short_s(s(&c["contract"])))),
                "new_auction" => ("auction", "Liquidation auction opened".to_string()),
                _ => {
                    let parts: std::vec::Vec<std::string::String> = reqs.iter().flat_map(|v| v.iter()).map(|q| {
                        let amt = q.amount as f64 / 1e7;
                        match q.request_type { 2 => format!("deposits {amt:.0} {} as collateral", sym(&q.address)), 4 => format!("borrows {amt:.0} {}", sym(&q.address)), t => format!("request {t} {}", sym(&q.address)) }
                    }).collect();
                    let borrow = reqs.iter().flat_map(|v| v.iter()).any(|q| q.request_type == 4);
                    (if borrow { "borrow" } else { "deposit" }, format!("{who} {}", parts.join(", ")))
                }
            };
            if r.is_err() {
                label.push_str(" (not replayed: token missing from the snapshot)");
            }
            trace.push(point(ledger, kind, label));
            let note = if fired_at.is_some() && c["fn"] == "submit" { " (after Bob left)" } else { "" };
            println!("  {ledger} {} {} by {}{} {}", short_s(s(&c["contract"])), s(&c["fn"]), short_s(s(&c["source"])), note, match &r { Ok(_) => "ok".to_string(), Err(e) => format!("REVERTED {e:?}") });
        }
        // the keeper's job, once per ledger
        if carol_fired.is_none() && hatch.check(&c_id).iter().any(|t| t) {
            hatch.trigger(&c_id, &carol);
            carol_fired = Some(ledger);
            println!("  >>> {ledger}: Carol's adapter-only order fires");
        }
        if fired_at.is_none() {
            let now = hatch.check(&id);
            if now.iter().any(|t| t) {
                let which: std::vec::Vec<_> = now.iter().enumerate().filter(|(_, t)| *t).map(|(i, _)| labels[i].clone()).collect();
                hatch.trigger(&id, &bob);
                fired_at = Some(ledger);
                println!("  >>> {ledger}: Hatch fires ({}); Bob receives {} XLM", which.join(", "), fmt(xlm_token.balance(&bob) - before));
                trace.push(point(ledger, "hatch", format!("Hatch fires: USTRY jumped >50% in one round. Keeper pulls Bob out: {} XLM", fmt(xlm_token.balance(&bob) - before))));
            }
        }
    }
    std::fs::write(format!("{DIR}yieldblox-trace.json"), serde_json::to_string_pretty(&serde_json::json!({
        "pool": s(&meta["pool"]), "bob": bob.to_string().to_string(), "alice": alice.to_string().to_string(), "steps": trace,
    })).unwrap()).unwrap();
    let first_borrow: u32 = meta["first_borrow_ledger"].as_u64().unwrap() as u32;
    let fired = fired_at.expect("Hatch never fired");
    // Alice, who didn't arm Hatch, tries to leave after the attack.
    let (a_sup, a_col) = position(&pool, &alice, &xlm);
    let alice_try = pool.try_submit(&alice, &alice, &alice, &exit_requests(&env, &xlm, a_sup, a_col));
    let res = pool.get_reserve(&xlm).data;
    let util = res.d_supply * res.d_rate * 10_000 / (res.b_supply * res.b_rate).max(1);
    println!("after the attack: XLM utilization {}.{:02}%; Alice ({} XLM) tries to withdraw: {}", util / 100, util % 100, fmt(a_sup + a_col),
        match &alice_try { Ok(Ok(_)) => "ok".to_string(), Ok(Err(e)) => format!("REVERTED {e:?}"), Err(e) => format!("REVERTED {e:?}") });
    println!("CAROL adapter_only_fired_at={carol_fired:?}");
    println!("RESULT fired_at={fired} first_borrow={first_borrow} lead_ledgers={} received={} supplied={}", first_borrow as i64 - fired as i64, fmt(xlm_token.balance(&bob) - before), fmt(supplied));
    assert!(fired < first_borrow, "Hatch fired too late");
    assert!(xlm_token.balance(&bob) - before >= supplied * 99 / 100);
}

/// XLM depositors with no debt at the snapshot, largest first: (total, address).
fn xlm_depositors(env: &Env, pool: &pool::Client, xlm: &Address) -> std::vec::Vec<(i128, Address)> {
    let mut out = std::vec::Vec::new();
    for (k, _) in env.to_ledger_snapshot().ledger_entries.iter() {
        let LedgerKey::ContractData(cd) = &**k else { continue };
        let ScVal::Vec(Some(v)) = &cd.key else { continue };
        if v.len() != 2 || !matches!(&v[0], ScVal::Symbol(sym) if sym.to_string() == "Positions") {
            continue;
        }
        let owner = Address::try_from_val(env, &Val::try_from_val(env, &ScVal::Address(cd.contract.clone())).unwrap()).unwrap();
        if owner != pool.address {
            continue;
        }
        let user = Address::try_from_val(env, &Val::try_from_val(env, &v[1]).unwrap()).unwrap();
        if !pool.get_positions(&user).liabilities.is_empty() {
            continue;
        }
        let (s, c) = position(pool, &user, xlm);
        if s + c > 0 {
            out.push((s + c, user));
        }
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out
}

/// A user's XLM in underlying tokens: (plain supply, collateral), from bTokens * b_rate.
fn position(pool: &pool::Client, user: &Address, asset: &Address) -> (i128, i128) {
    let reserve = pool.get_reserve(asset);
    let p = pool.get_positions(user);
    let i = reserve.config.index;
    let to = |b: i128| b * reserve.data.b_rate / 1_000_000_000_000;
    (to(p.supply.get(i).unwrap_or(0)), to(p.collateral.get(i).unwrap_or(0)))
}

/// Withdraw everything: MAX on each part the user holds (Blend caps it at the balance).
fn exit_requests(env: &Env, xlm: &Address, sup: i128, col: i128) -> Vec<pool::Request> {
    let mut v = Vec::new(env);
    if sup > 0 {
        v.push_back(pool::Request { address: xlm.clone(), amount: i128::MAX, request_type: 1 });
    }
    if col > 0 {
        v.push_back(pool::Request { address: xlm.clone(), amount: i128::MAX, request_type: 3 });
    }
    v
}

fn fmt(stroops: i128) -> std::string::String {
    format!("{:.2}", stroops as f64 / 1e7)
}
fn short(a: &Address) -> std::string::String {
    let st: String = a.to_string();
    let mut buf = [0u8; 56];
    st.copy_into_slice(&mut buf);
    short_s(core::str::from_utf8(&buf).unwrap())
}
fn short_s(a: &str) -> std::string::String {
    format!("{}…{}", &a[..5], &a[a.len() - 4..])
}

/// Hatch Autopilot on the same attack. Carol and Dana (the next two largest XLM depositors
/// after Bob and Alice whose accounts are in the snapshot) move their deposits into Autopilot vaults at the snapshot. Carol
/// turns the public price rule off, so only the trained model (held out from this
/// attack) can get her out; Dana keeps the default public rules and no model. A
/// watcher pokes the pool's memory every ledger and, for Carol, proves the model's
/// alarm with the secret proving key. Skipped without the snapshot or the trained
/// model files (zk/secret, never published).
#[test]
fn yieldblox_autopilot() {
    use crate::autopilot::{factory, memory, review, vault};
    const MODEL: &str = "../../zk/secret";
    if !std::path::Path::new(&format!("{MODEL}/pk.bin")).exists() {
        println!("skipped: {MODEL}/pk.bin not found (trained model is private)");
        return;
    }
    let Some((env, meta, calls)) = load() else { return };
    let a = |k: &str| Address::from_str(&env, s(&meta[k]));
    let (pool_id, xlm) = (a("pool"), a("xlm"));
    let pool = pool::Client::new(&env, &pool_id);
    soroban_sdk::token::StellarAssetClient::new(&env, &a("ustry")).mint(&a("attacker"), &(130_032_374_199 + 1_400_000_000_000));

    let mem = memory::Client::new(&env, &env.register(memory::WASM, ()));
    let admin = Address::from_str(&env, "GDIDAYNCTXAB2WD7V33B4JQMG7FU4IN4OBJKDLCNTLUIJLWN6AVJX7VL");
    let rev = env.register(review::WASM, (admin.clone(), admin.clone()));
    let (zk, model) = crate::zk::deploy(&env, MODEL);
    let wasm = env.deployer().upload_contract_wasm(vault::WASM);
    let fac = factory::Client::new(&env, &env.register(factory::WASM, (wasm, mem.address.clone(), zk, rev)));
    let rules = |price_jump_bps: u32, ai_exit: bool| vault::Rules {
        pools: vec![&env, pool_id.clone()],
        min_gain_bps: 50,
        min_hold: 1_440,
        max_moves_week: 2,
        cooldown: 100,
        tip: 0,
        price_jump_bps,
        exit_status: 4,
        ai_exit,
        model_pin: if ai_exit { Some(model.clone()) } else { None },
        peg_bps: 0,
    };
    let ranked = xlm_depositors(&env, &pool, &xlm);
    let xlm_token = soroban_sdk::token::TokenClient::new(&env, &xlm);
    let mut people = std::vec::Vec::new();
    // the snapshot holds only some accounts: take depositors (after Bob and Alice) whose account is in it
    let mut pick = ranked.iter().skip(2).map(|r| r.1.clone()).filter(|w| xlm_token.try_balance(w).is_ok());
    let (carol, dana) = (pick.next().unwrap(), pick.next().unwrap());
    for (name, who, r) in [("Carol", carol, rules(u32::MAX, true)), ("Dana", dana, rules(5_000, false))] {
        let (sup, col) = position(&pool, &who, &xlm);
        let w0 = xlm_token.balance(&who);
        pool.submit(&who, &who, &who, &exit_requests(&env, &xlm, sup, col));
        let amount = xlm_token.balance(&who) - w0;
        let v = vault::Client::new(&env, &fac.create(&who, &xlm, &soroban_sdk::IntoVal::into_val(&r, &env)));
        v.deposit(&amount, &Some(pool_id.clone()));
        println!("{name} {} moves {} XLM into an Autopilot vault", short(&who), fmt(amount));
        let w1 = xlm_token.balance(&who);
        people.push((name, who, v, amount, w1, None::<(u32, i128, &'static str)>));
    }
    let start = env.ledger().sequence();
    mem.poke(&pool_id);
    let mut stored = vec![&env, start];
    let mut by_ledger: std::collections::BTreeMap<u32, std::vec::Vec<&serde_json::Value>> = Default::default();
    for c in calls["calls"].as_array().unwrap() {
        by_ledger.entry(c["ledger"].as_u64().unwrap() as u32).or_default().push(c);
    }
    let end = calls["to"].as_u64().unwrap() as u32;
    let first_borrow = meta["first_borrow_ledger"].as_u64().unwrap() as u32;
    let mut alarm_json = serde_json::Value::Null;
    let mut model_alarms: std::vec::Vec<u32> = std::vec::Vec::new();
    let mut steps: std::vec::Vec<serde_json::Value> = std::vec::Vec::new();
    for ledger in start + 1..=end {
        let ts = calls["ledgers"][ledger.to_string()].as_u64().unwrap();
        env.ledger().with_mut(|l| {
            l.sequence_number = ledger;
            l.timestamp = ts;
        });
        for c in by_ledger.get(&ledger).into_iter().flatten() {
            let args: Vec<Val> = Vec::from_iter(
                &env,
                c["args"].as_array().unwrap().iter().map(|b| Val::try_from_val(&env, &ScVal::from_xdr_base64(s(b), Limits::none()).unwrap()).unwrap()),
            );
            let target = Address::from_str(&env, s(&c["contract"]));
            let _ = env.try_invoke_contract::<Val, soroban_sdk::Error>(&target, &Symbol::new(&env, s(&c["fn"])), args);
        }
        // the watcher, once per ledger
        if mem.poke(&pool_id) {
            stored.push_back(ledger);
        }
        let (from, to) = (stored.get(stored.len() - 2).unwrap(), stored.last().unwrap());
        let Some(f) = mem.features(&pool_id, &xlm) else { continue };
        let arg = f.iter().map(|x| x.to_string()).collect::<std::vec::Vec<_>>().join(",");
        let zk_cli = |args: &[&str]| std::process::Command::new("../../zk/target/release/hatch-zk").args(args).output().expect("run hatch-zk (cargo build --release in zk/)");
        let sc: serde_json::Value = serde_json::from_slice(&zk_cli(&["score", &format!("{MODEL}/model.json"), &arg]).stdout).unwrap();
        let alarm = sc["alarm"].as_bool().unwrap();
        if std::env::var("HATCH_DEBUG").is_ok() {
            println!("  {ledger} pair {from}->{to} x=[{arg}] score {} / {}", sc["score"], sc["threshold"]);
        }
        let out = alarm.then(|| zk_cli(&["prove", &format!("{MODEL}/model.json"), MODEL, &arg]));
        if let Some(o) = &out {
            assert!(o.status.success());
            model_alarms.push(ledger);
        }
        steps.push(serde_json::json!({ "ledger": ledger, "features": arg, "alarm": alarm }));
        for p in people.iter_mut() {
            if p.5.is_some() {
                continue;
            }
            let (name, who, v) = (p.0, &p.1, &p.2);
            let proof = if let (true, Some(o)) = (name == "Carol", &out) {
                std::fs::write("../../target/yb-alarm.json", &o.stdout).unwrap();
                let (pf, pr) = crate::zk::load_proof(&env, "../../target/yb-alarm.json");
                assert_eq!(pf, f);
                Some(vault::AlarmProof { model: model.clone(), from, to, features: f.clone(), proof: vault::Proof { a: pr.a, b: pr.b, c: pr.c } })
            } else {
                None
            };
            let why = if proof.is_some() { Some(5) } else if name == "Dana" { v.warning() } else { None };
            let Some(reason) = why else { continue };
            env.cost_estimate().budget().reset_unlimited();
            let got = v.exit(&admin, &proof);
            let cpu = env.cost_estimate().budget().cpu_instruction_cost();
            let label = match reason { 1 => "pool status", 2 => "price jump (public rule)", 3 => "value drop", 4 => "code changed", 5 => "model alarm (zero-knowledge proof)", _ => "other" };
            println!("  >>> {ledger}: {name}'s vault exits on {label}: {} XLM back to {} ({cpu} cpu)", fmt(got), short(who));
            p.5 = Some((ledger, got, label));
            if proof.is_some() {
                let pj: serde_json::Value = serde_json::from_slice(&out.as_ref().unwrap().stdout).unwrap();
                alarm_json = serde_json::json!({ "ledger": ledger, "from": from, "to": to, "features": pj["features"], "proof": { "a": pj["a"], "b": pj["b"], "c": pj["c"] }, "cpu": cpu });
            }
        }
    }
    let names: std::vec::Vec<&str> = hatch_model::FEATURE_NAMES.to_vec();
    let mut vhex = std::string::String::new();
    for b in model.to_array() {
        vhex.push_str(&format!("{b:02x}"));
    }
    let report = serde_json::json!({
        "pool": s(&meta["pool"]),
        "model_hash": vhex,
        "feature_names": names,
        "first_borrow_ledger": first_borrow,
        "model_alarm_ledgers": model_alarms,
        "alarm": alarm_json,
        "steps": steps,
        "people": people.iter().map(|p| serde_json::json!({
            "name": p.0, "account": p.1.to_string().to_string(), "deposited": p.3 as f64 / 1e7,
            "exit_ledger": p.5.map(|x| x.0), "received": p.5.map(|x| x.1 as f64 / 1e7), "reason": p.5.map(|x| x.2),
            "lead_ledgers": p.5.map(|x| first_borrow as i64 - x.0 as i64),
        })).collect::<std::vec::Vec<_>>(),
    });
    std::fs::write(format!("{DIR}yieldblox-autopilot.json"), serde_json::to_string_pretty(&report).unwrap()).unwrap();
    println!("model alarmed at ledgers {model_alarms:?}; first attacker borrow {first_borrow}");
    // What we found (see docs/BACKTEST.md): the public price rule fires on the fake price
    // itself, before the first borrow. The model alone scores that ledger just under
    // its threshold and fires later, on the drain; it still gets Carol out in full
    // because cash was left, but it is the rules that beat the attack.
    for p in &people {
        let (ledger, got, _) = p.5.unwrap_or_else(|| panic!("{} never got out", p.0));
        if p.0 == "Dana" {
            assert!(ledger < first_borrow, "Dana left at {ledger}, after the first borrow");
        }
        assert!(got >= p.3 * 99 / 100);
        assert_eq!(xlm_token.balance(&p.1) - p.4, got);
    }
}
