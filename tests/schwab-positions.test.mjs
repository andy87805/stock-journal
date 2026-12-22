import test from "node:test";
import assert from "node:assert/strict";
import { parseSchwabPositions, compareSchwabPositions } from "../web/schwab-positions.mjs";
import { basisPctFromBroker } from "../web/corporate-actions.mjs";
import { validateCashBalance, cashForSnapshot, cashStatus, cashActivity } from "../web/cash-balance.mjs";
import { leveragedExposure, LEVERAGED } from "../web/allocation.mjs";

// 合成資料：格式照嘉信持股頁匯出，數字與帳號都是假的
const HEADER = '"Symbol","Description","Qty (Quantity)","Price","Price Chng $ (Price Change $)","Price Chng % (Price Change %)","Mkt Val (Market Value)","Day Chng $ (Day Change $)","Day Chng % (Day Change %)","Cost Basis","Gain $ (Gain/Loss $)","Gain % (Gain/Loss %)","Reinvest?","Reinvest Capital Gains?","Asset Type",';
const row = (symbol, qty, price, mv, cost, type = "Equity") =>
  `"${symbol}","TEST CO","${qty}","${price}","$0.10","0.1%","${mv}","$1.00","0.1%","${cost}","$0.00","0%","No","N/A","${type}",`;
const csv = (title, rows) => [title, "", HEADER, ...rows].join("\n");

const SAMPLE = csv('"Positions for account Individual ...000 as of 05:27 AM ET, 2026/12/11"', [
  row("AAA", "10", "$12.00", "$120.00", "$100.00"),
  row("BRK/B", "2", "$500.00", "$1,000.00", "$900.00"),
  row("PBR/A", "5", "$10.00", "$50.00", "$60.00"),
  row("ECHO", "3", "$50.00", "$150.00", "$90.00"),
  row("NOCOST", "1", "$5.00", "$5.00", "--"),
  row("XYZ 12/18/2026 100.00 C", "-1", "$1.00", "-$100.00", "-$150.00", "Option"),
  '"Cash & Cash Investments","--","--","--","--","--","$1,234.56","$0.00","0%","--","--","--","--","--","Cash and Money Market",',
  '"Positions Total","","--","--","--","--","$2,559.56","$0.00","0%","$1,000.00","--","--","--","--","--",',
]);

test("parses Schwab positions export: time zone, money, aliases, cash, options", () => {
  const p = parseSchwabPositions("﻿" + SAMPLE);
  assert.equal(p.asOf, "2026-12-11T10:27:00.000Z"); // 冬令 EST = UTC-5
  assert.equal(p.asOfDate, "2026-12-11");
  assert.equal(p.asOfTime, "05:27");
  assert.equal(p.cash, 1234.56);
  assert.equal(p.total, 2559.56);
  assert.equal(p.options.length, 1);
  assert.deepEqual(p.holdings.map((h) => h.symbol), ["AAA", "BRK/B", "PBR/A", "ECHO", "NOCOST"]);
  assert.equal(p.holdings[1].marketValue, 1000);
  assert.equal(p.holdings[4].costBasis, null);
  assert.ok(!JSON.stringify(p).includes("...000"), "account number must not be kept");
});

test("summer export uses EDT and PM hours", () => {
  const p = parseSchwabPositions(csv('"Positions for account X as of 04:05 PM ET, 2026/07/01"', [row("AAA", "1", "$1", "$1", "$1")]));
  assert.equal(p.asOf, "2026-07-01T20:05:00.000Z");
  assert.equal(p.asOfTime, "16:05");
  assert.equal(p.cash, null);
});

test("all-accounts export merges the same symbol", () => {
  const text = [
    csv('"Positions for account A as of 09:00 AM ET, 2026/12/11"', [row("AAA", "1", "$1", "$1.00", "$1.00")]),
    csv('"Positions for account B as of 08:00 AM ET, 2026/12/11"', [row("AAA", "2", "$1", "$2.00", "$3.00"),
      '"Cash & Cash Investments","--","--","--","--","--","$5.00","--","--","--","--","--","--","--","Cash and Money Market",']),
  ].join("\n");
  const p = parseSchwabPositions(text);
  assert.equal(p.accounts, 2);
  assert.equal(p.asOfTime, "08:00");
  assert.deepEqual([p.holdings[0].quantity, p.holdings[0].costBasis, p.cash], [3, 4, 5]);
});

test("rejects files that are not a positions export", () => {
  assert.throws(() => parseSchwabPositions('"Date","Action"\n"01/01/2026","Buy"'), /Positions for/);
  assert.throws(() => parseSchwabPositions(csv('"Positions for account A as of 09:00 AM ET, 2026/12/11"', ['"AAA","x"'])
    .replace(HEADER, '"Symbol","Description"')), /Qty/);
});

test("compares broker holdings with App US positions using canonical symbols", () => {
  const p = parseSchwabPositions(SAMPLE);
  const rows = compareSchwabPositions(p, [
    { symbol: "AAA", shares: 10, totalCost: 100 },
    { symbol: "BRKB", shares: 1, totalCost: 450 }, { symbol: "BRK/B", shares: 1, totalCost: 450 },
    { symbol: "PBRA", shares: 4, totalCost: 50 },
    { symbol: "SATS", shares: 3, totalCost: 90 },
    { symbol: "GONE", shares: 7, totalCost: 70 },
  ]);
  const by = Object.fromEntries(rows.map((r) => [r.symbol, r]));
  assert.equal(by.AAA.status, "match");
  assert.equal(by["BRK/B"].status, "match");
  assert.equal(by["BRK/B"].appCost, 900);
  assert.equal(by["PBR/A"].status, "qty");
  assert.equal(by.ECHO.status, "match");
  assert.equal(by.NOCOST.status, "missingInApp");
  assert.equal(by.GONE.status, "missingAtBroker");
  assert.equal(rows[0].status, "qty", "differences come first");
});

test("spinoff basis is derived from broker cost only when share count is unchanged", () => {
  const pre = { shares: 10, avgCost: 32 };
  assert.equal(basisPctFromBroker(pre, { quantity: 10, costBasis: 302.5 }).pct, 94.5313);
  assert.equal(basisPctFromBroker(pre, { quantity: 12, costBasis: 302.5 }).pct, null);
  assert.equal(basisPctFromBroker(pre, { quantity: 10, costBasis: 400 }).pct, null);
  assert.equal(basisPctFromBroker(pre, null).pct, null);
  assert.equal(basisPctFromBroker(null, { quantity: 10, costBasis: 1 }).pct, null);
});

test("USD cash can come from the latest Schwab positions file", () => {
  const confirmedAt = new Date("2026-12-11T03:00:00Z");
  const record = validateCashBalance({ TWD: "100", USD: "", usdSource: "schwab", confirmed: true }, confirmedAt);
  assert.equal(record.balances.USD, null);
  assert.throws(() => validateCashBalance({ TWD: "100", USD: "", confirmed: true }, confirmedAt));
  const schwabCash = { amount: 1234.56, asOf: "2026-12-11T10:27:00.000Z", asOfDate: "2026-12-11" };
  const now = new Date("2026-12-12T04:00:00Z");
  const cash = cashForSnapshot(record, now, { schwabCash });
  assert.equal(cash.balances.USD, 1234.56);
  assert.equal(cash.sources.USD.source, "schwab-positions");
  assert.equal(cash.source, "mixed");
  assert.equal(cashForSnapshot(record, now), null, "no file, no USD cash");
  // 匯出當天（美東日期）或之後有美元動靜：不確定是否已含，不採用
  const trade = (day) => cashActivity({ trades: [{ market: "US", tradeDate: new Date(day + "T00:00:00+08:00") }] });
  assert.equal(cashForSnapshot(record, now, { schwabCash, activity: trade("2026-12-11") }), null);
  assert.ok(cashForSnapshot(record, now, { schwabCash, activity: trade("2026-12-10") }));
  // 台幣的動靜不影響美元
  assert.ok(cashForSnapshot(record, now, { schwabCash, activity: cashActivity({ trades: [{ market: "TW", tradeDate: "2026-12-10T16:00:00Z" }] }) }));
  // 超過 31 天
  assert.equal(cashForSnapshot(record, new Date("2027-01-12T12:00:00Z"), { schwabCash }), null);
  const status = cashStatus(record, now, { schwabCash });
  assert.deepEqual([status.USD.ok, status.USD.source, status.TWD.ok], [true, "schwab-positions", true]);
});

test("short leveraged ETF counts as negative exposure to its underlying", () => {
  assert.equal(LEVERAGED["US:NVD"].factor, -2);
  const out = leveragedExposure([
    { symbol: "NVDA", market: "US", valueTwd: 1000 },
    { symbol: "NVD", market: "US", valueTwd: 100 },
  ], 1100);
  const nvda = out.find((u) => u.underlying === "NVDA");
  assert.equal(nvda.effectiveTwd, 800);
});

test("latest unfinished Schwab import is reported with its reason", async () => {
  const { latestImportProblem } = await import("../web/import-freshness.mjs");
  const ok = { source: "schwab-json", status: "completed", startedAt: "2026-12-01T00:00:00Z", endedAt: "2026-12-01T00:01:00Z" };
  assert.equal(latestImportProblem([ok]), null);
  const failed = { source: "schwab-json", status: "interrupted", startedAt: "2026-12-11T12:00:00Z", error: "匯入紀錄與既有成交 ID 衝突（O 2025-11-14）" };
  assert.deepEqual(latestImportProblem([ok, failed]), { status: "interrupted", startedAt: failed.startedAt, error: failed.error, wroteNothing: true });
  assert.equal(latestImportProblem([failed, { ...ok, startedAt: "2026-12-12T00:00:00Z", endedAt: "2026-12-12T00:01:00Z" }]), null);
});

test("後來成功補匯過的中斷匯入不再擋快照；撤銷到一半的仍要處理", async () => {
  const { blockingImports } = await import("../web/import-freshness.mjs");
  const run = (status, day, sourceRows = 10, extra = {}) => ({ source: "schwab-json", status, sourceRows,
    startedAt: `2026-12-${day}T00:00:00Z`, audit: { newRecords: 1 }, ...extra });
  assert.deepEqual(blockingImports([run("interrupted", 10), run("completed", 11)]), []);
  assert.equal(blockingImports([run("interrupted", 10), run("completed", 11, 5)]).length, 1);
  assert.equal(blockingImports([run("completed", 10), run("interrupted", 11)]).length, 1);
  assert.deepEqual(blockingImports([run("interrupted", 11, 10, { audit: null })]), []);
  assert.equal(blockingImports([run("undo_partial", 10), run("completed", 11)]).length, 1);
});
