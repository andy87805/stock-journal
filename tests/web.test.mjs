import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { reconcile } from "../web/reconciliation.mjs";
import { archiveTrade, restoreTrade } from "../web/trash.mjs";
import { recordImport } from "../web/import-history.mjs";
import { valueSnapshot } from "../sync/value_snapshot.mjs";
import { buildPersonalBackup, PERSONAL_COLLECTIONS } from "../web/account-backup.mjs";
import { validateCashflow, cashflowTotals } from "../web/cashflows.mjs";
import { validateCashBalance, cashForSnapshot, cashActivity, cashStatus } from "../web/cash-balance.mjs";
import { canonicalSymbol, symbolVariants, SYMBOL_ALIASES } from "../web/symbol-aliases.mjs";
import { guessMarket, checkManualTrade } from "../web/trade-form.mjs";

test("cash balance requires explicit zero and carries forward only while nothing changed", () => {
  const now = new Date("2026-09-16T04:00:00Z");
  const cash = validateCashBalance({ TWD: "100", USD: "-2.50", confirmed: true }, now);
  assert.equal(cashForSnapshot(cash, now).balances.USD, -2.5);
  // 隔天、兩週後仍沿用，並標示確認時間
  const later = cashForSnapshot(cash, new Date("2026-09-30T04:00:00Z"));
  assert.equal(later.balances.TWD, 100);
  assert.equal(later.sources.USD.asOf, now.toISOString());
  // 超過 31 天不再沿用
  assert.equal(cashForSnapshot(cash, new Date("2026-10-18T04:00:00Z")), null);
  // 確認時間之前的快照不能用
  assert.equal(cashForSnapshot(cash, new Date("2026-09-16T03:00:00Z")), null);
  // 確認後有美元配息：現金已變，不沿用；確認當天的事件視為已含在確認裡
  const at = new Date("2026-09-20T04:00:00Z");
  assert.equal(cashForSnapshot(cash, at, { activity: cashActivity({ dividends: [{ currency: "USD", payDate: "2026-09-18T00:00:00Z" }] }) }), null);
  assert.ok(cashForSnapshot(cash, at, { activity: cashActivity({ dividends: [{ currency: "USD", payDate: "2026-09-16T00:00:00Z" }] }) }));
  assert.ok(cashForSnapshot(cash, at, { activity: cashActivity({ cashflows: [{ currency: "USD", date: "2026-09-18", status: "void" }] }) }));
  assert.equal(cashForSnapshot(cash, at, { activity: cashActivity({ trades: [{ market: "TW", tradeDate: new Date("2026-09-19T00:00:00Z") }] }) }), null);
  // 台北 9/17 午夜存成 9/16 16:00Z：仍是確認後的隔天，要判定為有異動
  assert.equal(cashForSnapshot(cash, at, { activity: cashActivity({ trades: [{ market: "TW", tradeDate: "2026-09-16T16:00:00+00:00" }] }) }), null);
  // 台北 9/16 午夜存成 9/15 16:00Z：確認當天，視為已含在確認裡
  assert.ok(cashForSnapshot(cash, at, { activity: cashActivity({ trades: [{ market: "TW", tradeDate: "2026-09-15T16:00:00Z" }] }) }));
  assert.throws(() => validateCashBalance({ TWD: "", USD: "0", confirmed: true }));
  assert.throws(() => validateCashBalance({ TWD: "0", USD: "0", confirmed: false }));
});

test("TWD can follow the Sinopac net balance only when the user opted in and it is fresh", () => {
  const now = new Date("2026-09-16T04:00:00Z");
  const cash = validateCashBalance({ TWD: "", USD: "10", confirmed: true, twdSource: "sinopac" }, now);
  assert.equal(cash.balances.TWD, null);
  const brokerCash = { currency: "TWD", net: 83000, asOf: "2026-09-20T06:00:00Z" };
  const at = new Date("2026-09-20T07:00:00Z");
  const tradesAfter = cashActivity({ lots: [{ currency: "TWD", tradeDate: "2026-09-18T00:00:00Z" }] });
  const result = cashForSnapshot(cash, at, { brokerCash, activity: tradesAfter });
  assert.equal(result.balances.TWD, 83000);
  assert.equal(result.sources.TWD.source, "sinopac");
  assert.equal(cashForSnapshot(cash, new Date("2026-09-25T07:00:00Z"), { brokerCash }), null);
  assert.equal(cashForSnapshot(cash, at), null);
  const status = cashStatus(cash, at, { brokerCash });
  assert.deepEqual([status.TWD.ok, status.TWD.amount, status.USD.ok], [true, 83000, true]);
  assert.equal(cashStatus(cash, at).TWD.ok, false);
  assert.throws(() => validateCashBalance({ TWD: "", USD: "10", confirmed: true }));
});

test("complete valuation includes verified cash but excludes unresolved options", () => {
  const now = new Date();
  const cashBalance = validateCashBalance({ TWD: "100", USD: "2", confirmed: true }, now);
  const input = { cashBalance, fx: { rate: 30, updatedAt: now.toISOString() } };
  assert.equal(valueSnapshot(input, now).totalAssetsTwd, 160);
  assert.equal(valueSnapshot({ ...input, options: [{ status: "open" }] }, now).totalAssetsTwd, null);
  assert.equal(valueSnapshot({ cashBalance }, now).complete, false);
});

test("cashflows validate dates amounts and supported currencies", () => {
  const base = { date: "2026-09-01", currency: "USD", direction: "deposit", amount: "10.25", fxRate: "31.2" };
  assert.equal(validateCashflow(base, "2026-09-16").amount, 10.25);
  for (const change of [{ date: "2026-02-30" }, { date: "2027-01-01" }, { amount: "-2" }, { amount: "0" },
    { amount: "1,000" }, { amount: "NaN" }, { amount: "1.234" }, { currency: "EUR" }, { direction: "dividend" }]) {
    assert.throws(() => validateCashflow({ ...base, ...change }, "2026-09-16"));
  }
});

test("net contributions stay separated by currency and exclude void entries", () => {
  assert.deepEqual(cashflowTotals([
    { status: "active", currency: "USD", direction: "deposit", amount: 100 },
    { status: "active", currency: "USD", direction: "withdrawal", amount: 25 },
    { status: "void", currency: "USD", direction: "deposit", amount: 999 },
    { status: "active", currency: "TWD", direction: "deposit", amount: 200 },
  ]), { TWD: 200, USD: 75 });
});

test("personal backup covers private collections and nested import journals only", async () => {
  const paths = [];
  const result = await buildPersonalBackup({ uid: "test", currentUid: () => "test",
    readCollection: async path => { paths.push(path); return path === "importRuns" ? [{ id: "run", data: {} }] : []; } });
  assert.equal(result.uid, "test");
  assert.equal(result.consistency, "sequential-read-not-atomic");
  assert.deepEqual(paths, [...PERSONAL_COLLECTIONS, "importRuns/run/changes"]);
  assert.ok(!paths.includes("allowlist"));
});

test("account switch or collection read failure rejects the entire backup", async () => {
  let uid = "first";
  await assert.rejects(buildPersonalBackup({ uid, currentUid: () => uid,
    readCollection: async () => { uid = "second"; return []; } }), /帳號已變更/);
  await assert.rejects(buildPersonalBackup({ uid: "first", currentUid: () => "first",
    readCollection: async () => { throw Error("offline"); } }), /offline/);
});

test("snapshots use shares times price, not dividend-inclusive broker PnL", () => {
  const now = new Date();
  const result = valueSnapshot({ positions: [{ symbol: "TEST", market: "TW", broker: "sinopac", currency: "TWD",
    shares: 10, lastPrice: 20, totalCost: 100, unrealizedPnl: 150, syncedAt: now.toISOString() }] }, now);
  assert.equal(result.knownHoldingsValueTwd, 200);
  assert.equal(result.totalAssetsTwd, null);
  assert.equal(result.cash, null);
  assert.equal(result.complete, false);
});

test("snapshot missing quotes and stale FX never fabricate full asset totals", () => {
  const now = new Date();
  const base = { positions: [{ symbol: "TEST", currency: "USD", shares: 2, lastPrice: 10,
    totalCost: 10, syncedAt: now.toISOString() }], fx: { rate: 30, updatedAt: "2000-01-01" } };
  assert.equal(valueSnapshot(base, now).holdingsComplete, false);
  base.fx.updatedAt = now.toISOString();
  assert.equal(valueSnapshot(base, now).knownHoldingsValueTwd, 600);
  base.positions[0].syncedAt = "2000-01-01";
  assert.equal(valueSnapshot(base, now).holdings[0].marketValue, null);
});
import { journalBatch, undoJournalBatch } from "../web/import-undo.mjs";

test("journal writes preserve before images alongside data, undo restores or removes", async () => {
  const db = new Map([["run", { status: "running" }], ["old", { note: "keep", price: 1 }]]);
  const tx = { get: async r => ({ exists: () => db.has(r.id), data: () => db.get(r.id) }),
    set: (r, d) => db.set(r.id, d), delete: r => db.delete(r.id), update: (r, d) => db.set(r.id, { ...db.get(r.id), ...d }) };
  const entries = ["old", "new"].map(id => ({ ref: { id }, journalRef: { id: "journal-" + id }, collection: "trades", data: { price: 2 } }));
  await journalBatch(tx, { id: "run" }, entries, () => {});
  assert.equal(db.get("old").note, "keep");
  assert.equal(db.get("journal-new").before, null);
  db.set("run", { status: "undoing" });
  await undoJournalBatch(tx, { id: "run" }, entries, () => {});
  assert.deepEqual(db.get("old"), { note: "keep", price: 1 });
  assert.equal(db.has("new"), false);
  await undoJournalBatch(tx, { id: "run" }, entries, () => {});
  assert.equal(db.get("old").price, 1);
});

test("undo conflicts and changed sessions stop before any writes", async () => {
  for (const mode of ["conflict", "session", "missing"]) {
    let writes = 0;
    const tx = { get: async r => ({ exists: () => !(mode === "missing" && r.id === "target"),
      data: () => r.id === "run" ? { status: "undoing" } : r.id === "journal" ?
        { collection: "trades", sourceId: "target", after: { price: 2 }, before: null } : { price: mode === "conflict" ? 3 : 2 } }),
      set: () => writes++, update: () => writes++, delete: () => writes++ };
    await assert.rejects(undoJournalBatch(tx, { id: "run" }, [{ ref: { id: "target" }, journalRef: { id: "journal" }, collection: "trades" }],
      () => { if (mode === "session") throw Error("account changed"); }));
    assert.equal(writes, 0);
  }
});

test("import history is created before writes and records confirmed progress", async () => {
  const log = [];
  const result = await recordImport({ metadata: { filename: "synthetic.json" },
    create: async d => log.push(d), update: async d => log.push(d),
    run: async (progress, audit) => { assert.equal(log[0].status, "running");
      await audit({ existingRecords: 2 }); await progress(3, 3); return 3; } });
  assert.equal(result, 3);
  assert.equal(log.at(-1).status, "completed");
  assert.equal(log.at(-1).confirmed, 3);
});

test("import history preserves interruption and refuses run when log creation fails", async () => {
  const log = [];
  await assert.rejects(recordImport({ metadata: {}, create: async () => {}, update: async d => log.push(d),
    run: async progress => { await progress(2, 4); throw Error("network"); } }), /network/);
  assert.equal(log.at(-1).status, "interrupted");
  assert.equal(log.at(-1).confirmed, 2);
  assert.equal(log.at(-1).error, "network");
  await assert.rejects(recordImport({ metadata: {}, create: async () => { throw Error("denied"); },
    update: async () => {}, run: async () => assert.fail("must not write") }), /denied/);
});

test("completed data but failed final log is not reported as rolled back", async () => {
  await assert.rejects(recordImport({ metadata: {}, create: async () => {},
    update: async () => { throw Error("network"); }, run: async () => 5 }), /資料已寫入/);
});

test("trash archive preserves all original fields in same transaction as deletion", async () => {
  const writes = [], original = { symbol: "TEST", quantity: 2, note: "keep me" };
  const tx = { get: async r => ({ exists: () => r.id === "source", data: () => original }),
    set: (r, d) => writes.push(["set", r.id, d]), delete: r => writes.push(["delete", r.id]) };
  assert.equal(await archiveTrade(tx, { id: "source" }, { id: "trash" }, "date", () => {}), true);
  assert.deepEqual(writes[0][2].data, original);
  assert.equal(writes[1][0], "delete");
});

test("trash restore refuses overwrite, invalid target, and account switch", async () => {
  for (const mode of ["ok", "existing", "invalid", "switch"]) {
    const writes = [];
    const payload = { collection: "trades", sourceId: mode === "invalid" ? "../bad" : "source", data: { note: "original" } };
    const tx = { get: async r => ({ exists: () => r.id === "trash" || mode === "existing", data: () => payload }),
      set: (r, d) => writes.push([r.id, d]), delete: r => writes.push([r.id]) };
    const run = restoreTrade(tx, { id: "trash" }, id => ({ id }), () => { if (mode === "switch") throw Error("account"); });
    if (mode === "ok") { await run; assert.equal(writes[0][1].note, "original"); assert.equal(writes.length, 2); }
    else { await assert.rejects(run); assert.equal(writes.length, 0); }
  }
});

test("reconciliation distinguishes missing baseline and actual cost discrepancy", () => {
  const p = { broker: "sinopac", market: "TW", symbol: "TEST", totalCost: 100, shares: 10, unrealizedPnl: 20 };
  const lot = { ...p, status: "open", cost: 90, tradeDate: new Date() };
  const input = { positions: [p], lots: [lot], book: { positions: [], issues: [] } };
  assert.equal(reconcile(input)[0].costDelta, -10);
  assert.equal(reconcile(input)[0].appShares, null);
  assert.equal(reconcile({ ...input, lots: [] })[0].costDelta, null);
  assert.equal(reconcile({ ...input, lots: [{ ...lot, cost: null }] })[0].costDelta, null);
  assert.equal(reconcile({ ...input, positions: [p, p] })[0].appCost, null);
  assert.equal(reconcile({ ...input, lots: [{ ...lot, broker: "other" }] })[0].appCost, null);
});

test("reconciliation retains quarantined symbols and never fabricates broker baseline", () => {
  const rows = reconcile({ book: { positions: [{ symbol: "A", shares: 2, avgCost: 10 }],
    issues: [{ symbol: "B", market: "US", message: "missing basis" }] } });
  assert.equal(rows[0].appCost, 20);
  assert.equal(rows[0].brokerCost, null);
  assert.equal(rows[1].messages[0], "missing basis");
});

const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return source.slice(from, to);
}
const ctx = vm.createContext({
  DAY_MS: 86400000, Date, console,
  positionKey: t => t.market + ":" + t.symbol,
  state: { personalQuotes: {}, quotes: {} },
  parseDate: value => value ? new Date(value) : null,
  symbolKey: (market, symbol) => market + ":" + symbol,
  symbolVariants, canonicalSymbol,
  defaultCorporateActions: () => [],
});
vm.runInContext(section("const SCHWAB_ACTIONS", "const BATCH_LIMIT"), ctx);
vm.runInContext(section("function computeBook(", "const marketValue ="), ctx);
const parse = rows => ctx.parseSchwabExport({ BrokerageTransactions: rows });
const option = (Action, Amount, Quantity = "1", Date = "01/02/2026") => ({
  Action, Amount, Quantity, Date, Symbol: "TEST 12/18/2026 100.00 C",
});
test("comma quantity and distinct identical fills survive repeated parsing", () => {
  const row = { Action: "Buy", Amount: "-$100", Quantity: "1,000", Price: "$0.10", Date: "01/02/2026", Symbol: "TEST" };
  const first = parse([row, row]).trades;
  assert.equal(first[0].quantity, 1000);
  assert.notEqual(first[0].externalId, first[1].externalId);
  assert.deepEqual(first.map(t => t.externalId), parse([row, row]).trades.map(t => t.externalId));
});
test("option closing cashflow is included", () => {
  const p = parse([option("Sell to Open", "$200"), option("Buy to Close", "-$50")]);
  assert.equal(p.options[0].realizedPnl, 150);
  assert.equal(p.options[0].contracts, 1);
  assert.equal(p.options[0].remainingContracts, 0);
});
test("multiple openings and partial close preserve outstanding premium", () => {
  const p = parse([option("Sell to Open", "$200"), option("Sell to Open", "$300"), option("Buy to Close", "-$50")]);
  assert.equal(p.options[0].realizedPnl, 200);
  assert.equal(p.options[0].openPremium, 250);
  assert.equal(p.options[0].contracts, 1);
  assert.equal(p.options[0].status, "open");
});
test("short history and corporate actions block rather than fabricate", () => {
  assert.equal(parse([option("Buy to Close", "-$50")]).unclassified.length, 1);
  assert.equal(parse([{ Action: "Reverse Split", Symbol: "TEST", Date: "01/02/2026" }]).unclassified.length, 1);
});
test("ignore list covers option underlying", () => {
  assert.equal(ctx.parseSchwabExport({ BrokerageTransactions: [option("Sell to Open", "$200")] }, ["TEST"]).options.length, 0);
});

test("invalid dates and malformed amounts are reported instead of becoming zero", () => {
  const base = { Action: "Buy", Symbol: "TEST", Quantity: "1", Price: "$10", Amount: "-$10", Date: "02/28/2026" };
  for (const change of [{ Date: "02/30/2026" }, { Price: "unknown" }, { Quantity: "1,2" }, { Amount: "Infinity" }]) {
    const p = parse([{ ...base, ...change }]);
    assert.equal(p.trades.length, 0);
    assert.equal(p.unclassified.length, 1);
  }
  assert.equal(parse([{ ...base, Date: "02/29/2024" }]).trades.length, 1);
  assert.throws(() => ctx.parseSchwabExport({ unrelated: [] }));
});

test("malformed option strike and expiry are not accepted", () => {
  for (const symbol of ["TEST 02/30/2026 100 C", "TEST 12/18/2026 10.2.3 C"]) {
    assert.equal(parse([{ ...option("Sell to Open", "$200"), Symbol: symbol }]).unclassified.length, 1);
  }
});
test("overselling isolates the symbol without silently truncating shares", () => {
  const t = (side, quantity) => ({ market: "US", symbol: "TEST", side, quantity, price: 100, tradeDate: new Date("2026-01-01") });
  const result = ctx.computeBook([t("buy", 10), t("sell", 15), { ...t("buy", 5), symbol: "OTHER" }]);
  assert.equal(result.issues[0].symbol, "TEST");
  assert.equal(result.lots.length, 0);
  assert.equal(result.positions.length, 1);
  assert.equal(result.positions[0].symbol, "OTHER");
  assert.equal(ctx.computeBook([t("buy", 10), t("sell", 5)]).positions[0].shares, 5);
});

test("verified ANET split preserves cost and is applied once per calculation", () => {
  const t = (side, quantity, price, day) => ({ broker: "schwab", market: "US", symbol: "ANET", side, quantity, price, tradeDate: new Date(day) });
  const trades = [t("buy", 2, 100, "2023-01-06"), t("sell", 2, 120, "2025-11-25"), t("sell", 4, 140, "2026-01-28")];
  const result = ctx.computeBook(trades);
  assert.equal(result.issues.length, 0);
  assert.equal(result.positions[0].shares, 2);
  assert.equal(result.positions[0].avgCost, 25);
  assert.equal(result.lots.reduce((s, l) => s + l.costBasis, 0) + 2 * 25, 200);
  assert.equal(ctx.computeBook(trades).positions[0].shares, 2);
  assert.equal(trades.length, 3);
  assert.equal(ctx.computeBook([t("buy", 2, 100, "2025-01-06")]).positions[0].shares, 2);
});
test("verified split pairs require both legs and exact quantities", () => {
  const legs = [
    { Action: "Stock Split", Symbol: "ANET", Date: "12/04/2024", Quantity: "8" },
    { Action: "Stock Split Adj", Symbol: "040413106", Date: "12/04/2024", Quantity: "-2" },
  ];
  assert.equal(parse(legs).unclassified.length, 0);
  assert.equal(parse(legs).trades.length, 0);
  assert.equal(parse([legs[0]]).unclassified.length, 1);
  assert.equal(parse([legs[0], { ...legs[1], Quantity: "-3" }]).unclassified.length, 2);
  assert.equal(parse([...legs, legs[0]]).unclassified.length, 3);
  assert.equal(parse([legs[0], { ...legs[1], Amount: "$1" }]).unclassified.length, 2);
  assert.equal(parse(legs.map(r => ({ ...r, Date: "12/05/2024" }))).unclassified.length, 2);
});

test("reverse split preserves cost and precedes effective-day sale", () => {
  const t = (side, quantity, price, day) => ({ broker: "schwab", market: "US", symbol: "ETH", side, quantity, price, tradeDate: new Date(day) });
  const trades = [t("buy", 50, 3, "2024-10-01"), t("sell", 2, 40, "2024-11-20")];
  const book = ctx.computeBook(trades);
  assert.equal(book.issues.length, 0);
  assert.equal(book.positions[0].shares, 3);
  assert.equal(book.positions[0].avgCost, 30);
  assert.equal(book.lots[0].realizedPnL, 20);
  assert.equal(book.positions[0].shares * book.positions[0].avgCost + book.lots[0].costBasis, 150);
  assert.equal(ctx.computeBook(trades).positions[0].shares, 3);
  assert.equal(trades.length, 2);
  assert.equal(ctx.computeBook([t("buy", 5, 30, "2024-11-20")]).positions[0].shares, 5);
  assert.equal(ctx.computeBook([t("buy", 51, 3, "2024-10-01")]).issues.length, 1);
  const pair = parse([
    { Action: "Reverse Split", Symbol: "ETH", Date: "11/20/2024", Quantity: "5" },
    { Action: "Reverse Split", Symbol: "38964R104", Date: "11/20/2024", Quantity: "-50" },
  ]);
  assert.equal(pair.unclassified.length, 0);
  assert.equal(pair.trades.length, 0);
});

test("split runs before same-day purchase and rejects invalid ratios", () => {
  const t = (side, quantity, day) => ({ broker: "schwab", market: "US", symbol: "ANET", side, quantity, price: 100, tradeDate: new Date(day) });
  const book = ctx.computeBook([t("buy", 2, "2024-01-01"), t("buy", 1, "2024-12-04")]);
  assert.equal(book.positions[0].shares, 9);
  const explicit = { ...t("split", 0, "2024-12-04"), splitRatio: 4 };
  assert.equal(ctx.computeBook([t("buy", 2, "2024-01-01"), explicit]).positions[0].shares, 8);
  assert.equal(ctx.computeBook([t("buy", 2, "2024-01-01"), { ...explicit, splitRatio: 0 }]).issues.length, 1);
});

const adjustedRows = () => [
  { Action: "Sell to Open", Symbol: "TSLL 12/19/2025 22.00 C", Quantity: "5", Amount: "$500", Date: "11/25/2025" },
  { Action: "Assigned", Symbol: "TSLL1 12/19/2025 22.00 C", Quantity: "5", Amount: "", Date: "12/19/2025" },
  { Action: "Assigned", Symbol: "", Description: "5 TSLL1 12/19/2025 22.00 C", Quantity: "", Amount: "-$289.70", Date: "12/19/2025" },
];

test("TSLL1 cash leg closes once and event replay preserves realized cashflow", () => {
  const rows = adjustedRows();
  const before = JSON.stringify(rows);
  const p = parse(rows);
  assert.equal(p.unclassified.length, 0);
  assert.equal(p.options.length, 1);
  const o = p.options[0];
  assert.equal(o.id, "schwab_TSLL_2025-12-19_22_C");
  assert.equal(o.remainingContracts, 0);
  assert.ok(Math.abs(o.realizedPnl - 210.30) < 0.000001);
  assert.equal(o.events.length, 2);
  assert.equal(o.events[1].SourceEvents.length, 2);
  assert.equal(parse(o.events).options[0].realizedPnl, o.realizedPnl);
  assert.equal(JSON.stringify(rows), before);
});

test("TSLL1 missing duplicate wrong-date or incorrect cash legs remain blocked", () => {
  const rows = adjustedRows();
  for (const sample of [rows.slice(0, 2), [...rows, rows[2]],
    [rows[0], rows[1], { ...rows[2], Amount: "-$1" }],
    [rows[0], rows[1], { ...rows[2], Date: "12/18/2025" }],
    [rows[0], rows[1], { ...rows[2], Amount: "$289.70" }],
    [rows[0], rows[1], { ...rows[2], Description: "4 TSLL1 12/19/2025 22.00 C" }]]) {
    assert.ok(parse(sample).unclassified.length > 0);
  }
});

test("TSLL1 expiration links pre-adjustment opening but never a new standard contract", () => {
  const rows = adjustedRows();
  const expired = { ...rows[1], Action: "Expired" };
  assert.equal(parse([rows[0], expired]).options[0].realizedPnl, 500);
  assert.ok(parse([{ ...rows[0], Date: "12/11/2025" }, expired]).unclassified.length);
  assert.ok(parse([expired]).unclassified.length);
  assert.equal(ctx.parseSchwabExport({ BrokerageTransactions: rows }, ["TSLL"]).options.length, 0);
});

test("FFIE old CUSIP is ignored only when FFIE was explicitly excluded", () => {
  const rows = [{ Action: "Reverse Split", Symbol: "307359703", Quantity: "-100", Date: "08/19/2024" }];
  assert.equal(parse(rows).unclassified.length, 1);
  const p = ctx.parseSchwabExport({ BrokerageTransactions: rows }, ["FFIE"]);
  assert.equal(p.unclassified.length, 0);
  assert.equal(p.skippedBySymbol, 1);
});

test("CMCSA spinoff cost is quarantined only for holdings across distribution", () => {
  const t = (side, day, symbol = "CMCSA") => ({ broker: "schwab", market: "US", symbol, side, quantity: 10, price: 30, tradeDate: new Date(day) });
  const original = [t("buy", "2025-01-01"), t("buy", "2025-01-01", "OTHER")];
  const result = ctx.computeBook(original);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].symbol, "CMCSA");
  assert.equal(result.positions.length, 1);
  assert.equal(result.positions[0].symbol, "OTHER");
  assert.equal(original.length, 2);
  assert.equal(ctx.computeBook([t("buy", "2025-01-01"), t("sell", "2026-01-02")]).issues.length, 0);
  assert.equal(ctx.computeBook([t("buy", "2026-01-05")]).issues.length, 0);
});

test("VSNT cash in lieu requests basis and is never classified as dividend or profit", () => {
  const p = parse([{ Action: "Cash In Lieu", Symbol: "VSNT", Date: "01/06/2026 as of 01/02/2026", Amount: "$15.47" }]);
  assert.equal(p.trades.length, 0);
  assert.equal(p.dividends.length, 0);
  assert.equal(p.unclassified.length, 1);
  assert.match(p.unclassified[0].why, /15.47/);
  assert.match(p.unclassified[0].why, /成本/);
});

test("VSNT cash in lieu completes a spinoff whose basis came from the positions file", () => {
  const row = { Action: "Cash In Lieu", Symbol: "VSNT", Date: "01/06/2026 as of 01/02/2026", Amount: "$15.47" };
  ctx.state.corporateActions = [{ id: "CMCSA-VSNT-2026-01-02", parentBasisPct: 94.55, confirmed: false }];
  try {
    const p = parse([row]);
    assert.equal(p.unclassified.length, 0);
    assert.equal(p.dividends.length, 0);
    assert.deepEqual({ ...p.spinoffCash }, { id: "CMCSA-VSNT-2026-01-02", parentBasisPct: 94.55, amount: 15.47 });
    // 沒有成本比例時仍然暫停
    ctx.state.corporateActions = [{ id: "CMCSA-VSNT-2026-01-02", confirmed: false }];
    assert.equal(parse([row]).unclassified.length, 1);
    assert.match(parse([row]).unclassified[0].why, /持股/);
  } finally {
    delete ctx.state.corporateActions;
  }
});

test("reinvestment reversal cancels the duplicated reinvest instead of being ignored", () => {
  const r = (Date, Action, Amount) => ({ Date, Action, Symbol: "TEST", Quantity: "0.05", Price: Action === "Reinvest Shares" ? "$50.00" : "", Amount });
  const rows = [r("11/17/2025 as of 11/14/2025", "Reinvest Shares", "-$2.50"), r("11/17/2025 as of 11/14/2025", "Reinvestment Adj", "$2.50"),
    r("11/14/2025", "Reinvest Shares", "-$2.50")];
  const p = parse(rows);
  assert.equal(p.unclassified.length, 0);
  assert.deepEqual([...p.trades.map(t => t.side)].sort(), ["buy", "buy", "sell"]);
  const book = ctx.computeBook(p.trades.map(t => ({ ...t, tradeDate: new Date(t.tradeDate) })));
  assert.ok(Math.abs(book.positions[0].shares - 0.05) < 1e-9);
  assert.deepEqual([...parse(rows).trades.map(t => t.externalId)], [...p.trades.map(t => t.externalId)]);
  // 沒有重新入帳的那一筆：不能扣，照舊忽略
  assert.equal(parse(rows.slice(0, 2)).trades.length, 1);
});

test("bond and CD prices quoted per 100 par are stored per 1 par without changing the id", () => {
  const row = (Action, Amount) => ({ Date: "05/01/2023", Action, Symbol: "000000AA0", Quantity: "1,000", Price: "$100.00", Amount, "Fees & Comm": "" });
  const p = parse([row("Buy", "-$1,000.00"), row("Sell", "$1,000.00")]);
  assert.deepEqual([...p.trades.map(t => t.price)], [1, 1]);
  assert.equal(p.trades[0].externalId, vm.runInContext(`stableId(["2023-05-01", "000000AA0", "B", 1000, 100, -1000])`, ctx));
  // 一般股票不受影響
  assert.equal(parse([{ Date: "05/01/2023", Action: "Buy", Symbol: "TEST", Quantity: "10", Price: "$100.00", Amount: "-$1,000.00" }]).trades[0].price, 100);
});

test("stale prices unavailable and manual quotes isolated", () => {
  ctx.state.quotes["US:TEST"] = { price: 100, updatedAt: new Date().toISOString() };
  assert.equal(ctx.quoteFor("US", "TEST").price, 100);
  ctx.state.personalQuotes["US:TEST"] = { price: 110, updatedAt: new Date().toISOString() };
  assert.equal(ctx.quoteFor("US", "TEST").price, 110);
  assert.equal(ctx.state.quotes["US:TEST"].price, 100);
  ctx.state.personalQuotes["US:TEST"].updatedAt = "2000-01-01";
  assert.equal(ctx.quoteFor("US", "TEST").price, 100);
  ctx.state.quotes["US:TEST"].updatedAt = "2000-01-01";
  assert.equal(ctx.quoteFor("US", "TEST"), null);
});
test("imports target only personal collections", async () => {
  const writes = [];
  const c = vm.createContext({
    Date, parseSchwabDate: () => "2026-01-01",
    session: { uid: "test" },
    symbolKey: (market, symbol) => market + ":" + symbol,
    myDoc: (name, id) => "users/test/" + name + "/" + id,
    getDoc: async () => ({ exists: () => false }),
    commitInBatches: async list => writes.push(...list),
  });
  vm.runInContext(section("async function importSchwab(", "/* ---------- charts"), c);
  await c.importSchwab({ unclassified: [], trades: [], dividends: [], options: [], names: { TEST: "Test" }, range: {} });
  assert.equal(writes[0].ref, "users/test/symbols/US:TEST");
});

test("re-import may correct a bond stored at per-100 price, but other changes still conflict", async () => {
  const bond = { broker: "schwab", symbol: "000000AA0", market: "US", currency: "USD", side: "buy", quantity: 1000, fee: 0, tax: 0,
    tradeDate: "2023-05-01T00:00:00Z", externalId: "x" };
  const run = async (stored, next) => {
    const writes = [];
    const c = vm.createContext({
      Date, session: { uid: "test" }, symbolKey: (m, s) => m + ":" + s,
      myDoc: (name, id) => "users/test/" + name + "/" + id,
      getDoc: async () => ({ exists: () => true, data: () => stored }),
      commitInBatches: async list => writes.push(...list),
    });
    vm.runInContext(section("async function importSchwab(", "/* ---------- charts"), c);
    await c.importSchwab({ unclassified: [], trades: [next], dividends: [], options: [], names: {}, range: {} });
    return writes.length;
  };
  assert.equal(await run({ ...bond, price: 100 }, { ...bond, price: 1, priceBasis: "per-1-par" }), 1);
  await assert.rejects(run({ ...bond, price: 100 }, { ...bond, price: 1 }), /ID 衝突/);
  await assert.rejects(run({ ...bond, price: 100, quantity: 999 }, { ...bond, price: 1, priceBasis: "per-1-par" }), /ID 衝突/);
});

test("re-import skips records whose stored content is identical", async () => {
  const trade = { broker: "schwab", symbol: "TEST", market: "US", currency: "USD", side: "buy", quantity: 1, price: 10, fee: 0, tax: 0,
    tradeDate: "2026-01-02T00:00:00Z", externalId: "a" };
  const stored = { a: { ...trade, note: "使用者備註", syncedAt: "old" }, b: { ...trade, externalId: "b", fee: 0 } };
  const written = [];
  const c = vm.createContext({ Date, session: { uid: "test" }, symbolKey: (m, s) => m + ":" + s,
    myDoc: (name, id) => name + "/" + id,
    getDoc: async (ref) => { const d = stored[ref.split("_").at(-1)]; return { exists: () => Boolean(d), data: () => d }; },
    commitInBatches: async (list) => { written.push(...list.map((w) => w.ref)); },
  });
  vm.runInContext(section("async function importSchwab(", "/* ---------- charts"), c);
  const n = await c.importSchwab({ unclassified: [], dividends: [], options: [], names: {}, range: {},
    trades: [trade, { ...trade, externalId: "b", side: "buy", quantity: 1, fee: 0, tax: 0, price: 10, priceBasis: undefined }, { ...trade, externalId: "c" }] });
  assert.deepEqual([...written], ["trades/schwab_c"]);
  assert.equal(n, 1);
});

test("delete uses actual ledger shape and never expands symbol scope", async () => {
  const refs = [];
  const c = vm.createContext({
    el: (tag, attrs, children) => ({ tag, ...attrs, children }),
    confirm: () => true,
    myDoc: (name, id) => name + "/" + id,
    moveTradesToTrash: async list => refs.push(...list),
  });
  vm.runInContext(section("function deleteFilteredPanel(", "/* ---------- 設定"), c);
  const panel = c.deleteFilteredPanel([
    { symbol: "TEST", trade: { id: "one" } },
    { symbol: "TEST", trade: null },
  ]);
  await panel.children[1].onclick();
  assert.deepEqual(refs, ["one"]);
});

test("legacy adjusted option document blocks import before writes", async () => {
  let commits = 0;
  const c = vm.createContext({ Date, session: { uid: "test" },
    contractKey: o => "schwab_" + o.underlying + "_2025-12-19_22_C",
    myDoc: (name, id) => name + "/" + id,
    getDoc: async () => ({ exists: () => true }),
    commitInBatches: async () => { commits++; },
  });
  vm.runInContext(section("async function importSchwab(", "/* ---------- charts"), c);
  await assert.rejects(c.importSchwab({ unclassified: [], trades: [], dividends: [], names: {},
    options: [{ id: "original", adjustment: { symbol: "TSLL1" } }] }), /調整合約/);
  assert.equal(commits, 0);
});

test("option overwrite requires all prior events including duplicate occurrences", async () => {
  const opening = option("Sell to Open", "$200");
  const closing = option("Buy to Close", "-$50");
  for (const [oldRows, newRows, allowed] of [
    [[opening, closing], [opening], false],
    [[opening, opening], [opening], false],
    [[opening], [opening, closing], true],
    [[opening, closing], [opening, closing], true],
    [[], [opening], false],
    [[opening], [{ ...opening, Amount: "$201" }], false],
  ]) {
    const written = [];
    const c = vm.createContext({ Date, session: { uid: "test" },
      parseSchwabDate: v => v,
      myDoc: (name, id) => name + "/" + id,
      getDoc: async () => ({ exists: () => true, data: () => ({ openDate: "2026-01-02", events: oldRows }) }),
      commitInBatches: async (list) => { written.push(...list.map((w) => w.ref)); },
    });
    vm.runInContext(section("async function importSchwab(", "/* ---------- charts"), c);
    const parsed = { unclassified: [], trades: [], dividends: [], names: {},
      range: { from: "2020-01-01", to: "2026-12-31" }, options: [{ id: "same", events: newRows }] };
    await c.importSchwab(parsed);
    // 對不上時不覆寫既有合約（其餘資料照常匯入），並列出保留的合約
    assert.deepEqual([...written], allowed ? ["options/same"] : []);
    assert.equal(parsed.keptOptions.length, allowed ? 0 : 1);
  }
});

test("option event comparison ignores export formatting differences", async () => {
  const opening = option("Sell to Open", "$1,200.00");
  const written = [];
  const c = vm.createContext({ Date, session: { uid: "test" }, parseSchwabDate: v => v,
    myDoc: (name, id) => name + "/" + id,
    getDoc: async () => ({ exists: () => true, data: () => ({ openDate: "2026-01-02", events: [{ ...opening, Amount: "1200" }] }) }),
    commitInBatches: async (list) => { written.push(...list.map((w) => w.ref)); },
  });
  vm.runInContext(section("async function importSchwab(", "/* ---------- charts"), c);
  const parsed = { unclassified: [], trades: [], dividends: [], names: {},
    range: { from: "2020-01-01", to: "2026-12-31" }, options: [{ id: "same", events: [opening] }] };
  await c.importSchwab(parsed);
  assert.deepEqual([...written], ["options/same"]);
});

test("merged adjustment source events compare equal to original legs", async () => {
  const rows = adjustedRows();
  let commits = 0;
  const c = vm.createContext({ Date, session: { uid: "test" }, parseSchwabDate: v => v,
    myDoc: (name, id) => name + "/" + id,
    getDoc: async () => ({ exists: () => true, data: () => ({ events: rows }) }),
    commitInBatches: async () => { commits++; },
  });
  vm.runInContext(section("async function importSchwab(", "/* ---------- charts"), c);
  await c.importSchwab({ unclassified: [], trades: [], dividends: [], names: {},
    range: { from: "2020-01-01", to: "2026-12-31" },
    options: [{ id: "same", events: [rows[0], { ...rows[1], SourceEvents: [rows[1], rows[2]] }] }] });
  assert.equal(commits, 1);
});

test("import conflict preflight writes nothing", async () => {
  let commits = 0;
  const c = vm.createContext({ Date, session: { uid: "test" },
    myDoc: (name, id) => name + "/" + id,
    getDoc: async () => ({ exists: () => true, data: () => ({ symbol: "DIFFERENT" }) }),
    commitInBatches: async () => { commits++; },
  });
  vm.runInContext(section("async function importSchwab(", "/* ---------- charts"), c);
  await assert.rejects(c.importSchwab({ unclassified: [], options: [], dividends: [], names: {},
    trades: [{ symbol: "TEST", externalId: "same" }] }), /ID/);
  assert.equal(commits, 0);
});

test("changing accounts during preflight stops all writes", async () => {
  let commits = 0;
  const session = { uid: "first" };
  const c = vm.createContext({ Date, session,
    myDoc: (name, id) => name + "/" + id,
    getDoc: async () => { session.uid = "second"; return { exists: () => false }; },
    commitInBatches: async () => { commits++; },
  });
  vm.runInContext(section("async function importSchwab(", "/* ---------- charts"), c);
  await assert.rejects(c.importSchwab({ unclassified: [], options: [{ id: "option" }], dividends: [], names: {}, trades: [] }), /帳號/);
  assert.equal(commits, 0);
});

test("failed import reports confirmed batches without claiming rollback", async () => {
  let commits = 0;
  const c = vm.createContext({ session: { uid: "first" }, BATCH_LIMIT: 1, db: {},
    writeBatch: () => ({ set() {}, commit: async () => { if (++commits === 2) throw Error("network"); } }),
  });
  vm.runInContext(section("async function commitInBatches(", "async function importSchwab("), c);
  await assert.rejects(c.commitInBatches([{ ref: "one", data: {} }, { ref: "two", data: {} }]), /已確認寫入 1 \/ 2.*本批結果未確認/);
  assert.equal(commits, 2);
});

test("account change on final import batch cannot report success", async () => {
  const session = { uid: "first" };
  const c = vm.createContext({ session, BATCH_LIMIT: 450, db: {},
    writeBatch: () => ({ set() {}, commit: async () => { session.uid = "second"; } }),
  });
  vm.runInContext(section("async function commitInBatches(", "async function importSchwab("), c);
  await assert.rejects(c.commitInBatches([{ ref: "one", data: {} }]), /帳號已變更/);
});

test("delete halts after account switch and reports uncertain failure", async () => {
  for (const mode of ["switch", "failure", "signed-out"]) {
    let commits = 0;
    const session = { uid: mode === "signed-out" ? null : "first" };
    const c = vm.createContext({ session, BATCH_LIMIT: 1, db: {},
      writeBatch: () => ({ delete() {}, commit: async () => {
        commits++;
        if (mode === "switch") session.uid = "second";
        if (mode === "failure") throw Error("network");
      } }),
    });
    vm.runInContext(section("async function deleteDocsInBatches(", "/* ---------- 嘉信匯出檔解析"), c);
    await assert.rejects(c.deleteDocsInBatches(["one", "two"]), mode === "failure" ? /本批結果未確認/ : /帳號已變更/);
    assert.equal(commits, mode === "signed-out" ? 0 : 1);
  }
});

test("import lock rejects competing tabs and releases after failure", async () => {
  let busy = false, release;
  const c = vm.createContext({ session: { uid: "first" }, navigator: { locks: {
    request: async (key, config, callback) => {
      assert.equal(key, "stock-journal:import:first");
      assert.equal(config.ifAvailable, true);
      if (busy) return callback(null);
      busy = true;
      try { return await callback({ name: key }); } finally { busy = false; }
    },
  } } });
  vm.runInContext(section("async function withImportLock(", "async function importSchwab("), c);
  const first = c.withImportLock(() => new Promise(resolve => { release = resolve; }));
  await assert.rejects(c.withImportLock(() => assert.fail("must not run")), /另一個分頁/);
  release(1);
  assert.equal(await first, 1);
  await assert.rejects(c.withImportLock(() => { throw Error("write failed"); }), /write failed/);
  assert.equal(await c.withImportLock(() => 2), 2);
});

test("unsupported locks and changed account never begin import", async () => {
  for (const changed of [false, true]) {
    const session = { uid: "first" };
    const c = vm.createContext({ session, navigator: changed ? { locks: { request: async (k, o, cb) => {
      session.uid = "second"; return cb({});
    } } } : {} });
    vm.runInContext(section("async function withImportLock(", "async function importSchwab("), c);
    await assert.rejects(c.withImportLock(() => assert.fail("must not run")), changed ? /帳號已變更/ : /不支援/);
  }
});

test("changing accounts between batches stops remaining writes", async () => {
  let commits = 0;
  const session = { uid: "first" };
  const c = vm.createContext({ session, BATCH_LIMIT: 1, db: {},
    writeBatch: () => ({ set() {}, commit: async () => { commits++; session.uid = "second"; } }),
  });
  vm.runInContext(section("async function commitInBatches(", "async function importSchwab("), c);
  await assert.rejects(c.commitInBatches([{ ref: "one", data: {} }, { ref: "two", data: {} }]), /帳號/);
  assert.equal(commits, 1);
});

test("symbol aliases merge the same security and ignore lists cover every spelling", () => {
  assert.equal(canonicalSymbol("US", "BRKB"), "BRK/B");
  assert.equal(canonicalSymbol("US", "BRK/B"), "BRK/B");
  assert.equal(canonicalSymbol("TW", "BRKB"), "BRKB");
  assert.deepEqual(symbolVariants("US", "BRK/B").sort(), ["BRK/B", "BRKB"]);
  assert.deepEqual(symbolVariants("US", "AAPL"), ["AAPL"]);
  for (const target of Object.values(SYMBOL_ALIASES)) assert.equal(SYMBOL_ALIASES["US:" + target], undefined, "alias chains are not allowed");
  const day = "2026-01-05T00:00:00Z";
  const snap = valueSnapshot({ trades: [
    { symbol: "BRKB", market: "US", currency: "USD", broker: "schwab", side: "buy", quantity: 8, price: 400, fee: 0, tradeDate: day },
    { symbol: "BRK/B", market: "US", currency: "USD", broker: "schwab", side: "buy", quantity: 2, price: 450, fee: 0, tradeDate: day },
  ], quotes: { "US:BRK-B": { price: 500, updatedAt: "2026-01-06T00:00:00Z" } } }, new Date("2026-01-06T01:00:00Z"));
  assert.equal(snap.holdings.length, 1);
  assert.equal(snap.holdings[0].symbol, "BRK/B");
  assert.equal(snap.holdings[0].shares, 10);
  assert.equal(snap.holdings[0].marketValue, 5000);
});

test("manual trade form guesses market and flags likely mistakes", () => {
  assert.equal(guessMarket("2330"), "TW");
  assert.equal(guessMarket("00937B"), "TW");
  assert.equal(guessMarket("AIPO"), "US");
  assert.equal(guessMarket("BRK/B"), "US");
  assert.equal(guessMarket("66405SCZ1"), "US"); // CUSIP（美國定存單）
  assert.equal(guessMarket("307359703"), "US");
  assert.equal(guessMarket("00406A"), "TW");
  assert.equal(guessMarket(""), null);
  const base = { symbol: "AIPO", market: "TW", side: "buy", quantity: 55, price: 27.5, fee: 0, tax: 0, date: "2026-12-01" };
  assert.match(checkManualTrade(base, 0).warnings[0], /看起來是美股/);
  assert.deepEqual(checkManualTrade({ ...base, market: "US" }, 0), { errors: [], warnings: [] });
  assert.ok(checkManualTrade({ ...base, symbol: "2330", quantity: 1.5 }, 0).errors.includes("台股股數必須是整數"));
  assert.deepEqual(checkManualTrade({ ...base, market: "US", quantity: 0.0415 }, 0).errors, []);
  assert.match(checkManualTrade({ ...base, market: "US", side: "sell", quantity: 10 }, 5).warnings[0], /超過目前已知持股 5 股/);
  assert.deepEqual(checkManualTrade({ ...base, market: "US", side: "sell", quantity: 5 }, 5).warnings, []);
  assert.ok(checkManualTrade({ ...base, price: 0 }, 0).errors.includes("成交價要大於 0"));
  assert.ok(checkManualTrade({ ...base, date: "2999-01-01" }, 0).errors.includes("日期不能是未來"));
});

test("Schwab import freshness uses completed runs and falls back to trade sync times", async () => {
  const { schwabImportFreshness } = await import("../web/import-freshness.mjs");
  const now = new Date("2026-12-11T00:00:00Z");
  const runs = [
    { source: "schwab-json", status: "completed", startedAt: "2026-11-01T00:00:00Z", endedAt: "2026-11-01T00:01:00Z" },
    { source: "schwab-json", status: "interrupted", startedAt: "2026-12-10T00:00:00Z" },
    { source: "other", status: "completed", startedAt: "2026-12-10T00:00:00Z" },
  ];
  const stale = schwabImportFreshness({ runs }, now);
  assert.deepEqual([stale.ageDays, stale.stale], [39, true]);
  const fresh = schwabImportFreshness({ runs, trades: [{ broker: "schwab", syncedAt: "2026-12-05T00:00:00Z" }, { broker: "manual", syncedAt: "2026-12-10T00:00:00Z" }] }, now);
  assert.deepEqual([fresh.ageDays, fresh.stale], [6, false]);
  assert.deepEqual(schwabImportFreshness({}, now), { lastImportAt: null, ageDays: null, stale: true });
});

test("leveraged ETFs add notional exposure to their underlying", async () => {
  const { leveragedExposure } = await import("../web/allocation.mjs");
  const rows = [
    { symbol: "TSLA", market: "US", valueTwd: 700 },
    { symbol: "TSLL", market: "US", valueTwd: 150 },
    { symbol: "NVDX", market: "US", valueTwd: 10 },
    { symbol: "0050", market: "TW", valueTwd: 140 },
  ];
  const out = leveragedExposure(rows, 1000);
  assert.deepEqual(out.map((r) => [r.underlying, r.directTwd, r.viaLeveragedTwd, r.effectiveTwd, r.effectivePct]),
    [["TSLA", 700, 300, 1000, 100], ["NVDA", 0, 20, 20, 2]]);
});

test("rebalance targets validate and report deviations beyond tolerance", async () => {
  const { validateTargets, targetDeviations } = await import("../web/allocation.mjs");
  assert.throws(() => validateTargets({ currency: { TWD: "60", USD: "30" } }), /加總要是 100/);
  assert.throws(() => validateTargets({ currency: { TWD: "60", USD: "" } }), /全部填寫/);
  assert.throws(() => validateTargets({}), /至少設定/);
  const t = validateTargets({ currency: { TWD: "50", USD: "50" }, maxSymbolPct: "10" }, new Date("2026-12-11T00:00:00Z"));
  assert.deepEqual([t.assetClass, t.tolerancePct, t.maxSymbolPct], [null, 5, 10]);
  const rows = targetDeviations(t, { currency: { TWD: 400, USD: 600 }, symbol: { "US:TSLA": 150, "TW:0050": 90 } }, 1000);
  assert.deepEqual(rows.map((r) => [r.key, r.diffPct, r.diffTwd, r.status]),
    [["TWD", -10, -100, "under"], ["USD", 10, 100, "over"], ["US:TSLA", 5, 50, "over"]]);
});

test("daily price change uses previous snapshot prices and current shares only", async () => {
  const { dailyPriceChange } = await import("../web/allocation.mjs");
  const prev = { date: "2026-12-10", holdings: [
    { symbol: "2330", market: "TW", currency: "TWD", shares: 10, marketValue: 10000 },
    { symbol: "BRKB", market: "US", currency: "USD", shares: 2, marketValue: 1000 },
  ] };
  const now = [
    { symbol: "2330", market: "TW", currency: "TWD", shares: 10, marketValue: 10500 },
    { symbol: "BRK/B", market: "US", currency: "USD", shares: 2, marketValue: 990 },
    { symbol: "NEW", market: "US", currency: "USD", shares: 1, marketValue: 50 },
  ];
  const r = dailyPriceChange(prev, now, 30);
  assert.deepEqual([r.since, r.changeTwd, r.covered, r.skipped], ["2026-12-10", 500 - 300, 2, 1]);
  assert.equal(r.changePct, 0.5);
  assert.equal(dailyPriceChange(null, now, 30), null);
});

test("confirmed CMCSA→VSNT spinoff splits cost and books cash in lieu", async () => {
  const { confirmedSpinoffs, validateSpinoffConfirmation } = await import("../web/corporate-actions.mjs");
  const id = "CMCSA-VSNT-2026-01-02";
  assert.throws(() => validateSpinoffConfirmation(id, { parentBasisPct: "100", confirmed: true }), /0–100/);
  assert.throws(() => validateSpinoffConfirmation(id, { parentBasisPct: "94.55", confirmed: true, needsCash: true }), /Cash In Lieu/);
  const saved = { id, ...validateSpinoffConfirmation(id, { parentBasisPct: "94.55", cashInLieu: "15.47", confirmed: true, needsCash: true }) };
  const actions = confirmedSpinoffs([saved]);
  // 60 股 CMCSA、均價 30（成本 1800）→ 2.4 股 VSNT：2 股留著，0.4 股換現金
  const trades = [{ broker: "schwab", market: "US", symbol: "CMCSA", currency: "USD", side: "buy", quantity: 60, price: 30, fee: 0, tradeDate: new Date("2025-06-01") }];
  const book = ctx.computeBook(trades, actions);
  assert.equal(book.issues.length, 0);
  const pos = Object.fromEntries(book.positions.map((p) => [p.symbol, p]));
  assert.ok(Math.abs(pos.CMCSA.shares * pos.CMCSA.avgCost - 1800 * 0.9455) < 1e-6);
  assert.ok(Math.abs(pos.VSNT.shares - 2) < 1e-9);
  const childCost = 1800 * 0.0545;
  assert.ok(Math.abs(pos.VSNT.shares * pos.VSNT.avgCost - childCost * 2 / 2.4) < 1e-6);
  const lot = book.lots.find((l) => l.symbol === "VSNT");
  assert.ok(Math.abs(lot.realizedPnL - (15.47 - childCost * 0.4 / 2.4)) < 1e-6);
  // 總成本守恆：CMCSA + VSNT 剩餘 + 零股成本 = 原成本
  assert.ok(Math.abs(pos.CMCSA.shares * pos.CMCSA.avgCost + pos.VSNT.shares * pos.VSNT.avgCost + lot.costBasis - 1800) < 1e-6);
  // 未確認時照舊隔離
  assert.equal(ctx.computeBook(trades, []).issues[0].symbol, "CMCSA");
});

test("snapshot engine applies the same confirmed spinoff", async () => {
  const { valueSnapshot, heldSymbols } = await import("../sync/value_snapshot.mjs");
  const now = new Date("2026-12-11T06:00:00Z");
  const data = {
    trades: [{ broker: "schwab", market: "US", symbol: "CMCSA", currency: "USD", side: "buy", quantity: 50, price: 30, fee: 0, tradeDate: "2025-06-01T00:00:00Z" }],
    corporateActions: [{ id: "CMCSA-VSNT-2026-01-02", parentBasisPct: 94.55, cashInLieu: null, confirmed: true }],
    quotes: {}, positions: [],
  };
  const snap = valueSnapshot(data, now);
  assert.deepEqual(snap.holdings.map((h) => [h.symbol, h.shares]).sort(), [["CMCSA", 50], ["VSNT", 2]]);
  assert.ok(!snap.issues.some((i) => i.includes("VSNT 分拆")));
  assert.deepEqual(heldSymbols(data, now), ["US:CMCSA", "US:VSNT"]);
});

test("產業：對照表優先，再來是同步寫入的分類，美股 ETF 靠名稱認", async () => {
  const { resolveSector } = await import("../web/sectors.mjs");
  assert.equal(resolveSector("2330", "其他"), "半導體");
  assert.equal(resolveSector("ZZZ", "Media", "Some ETF"), "Media");
  assert.equal(resolveSector("ZZZ", undefined, "Test Semiconductor ETF"), "ETF");
  assert.equal(resolveSector("ZZZ", undefined, "Test Msci Usaetf"), "ETF");
  assert.equal(resolveSector("ZZZ", undefined, "Etfoo Inc"), "未分類");
});

test("個人備份包含分拆確認、嘉信持股檔與永豐現金", () => {
  for (const name of ["corporateActions", "brokerPositions", "brokerCash"]) assert.ok(PERSONAL_COLLECTIONS.includes(name), name);
});
