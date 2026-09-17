import test from "node:test";
import assert from "node:assert/strict";
import { performanceReport } from "../web/performance.mjs";
import { optionIdentity, validateOptionMark, optionValue } from "../web/option-marks.mjs";
import { valueSnapshot } from "../sync/value_snapshot.mjs";
import { validateCashflow } from "../web/cashflows.mjs";
import { validateBaseline, compareBaseline } from "../web/broker-baseline.mjs";

const row = (date, value, price = 100) => ({ date, complete: true, totalAssetsTwd: value, benchmarks: { SPY: { valueTwd: price } } });
const config = { start: "2026-09-01", end: "2026-09-11", confirmed: true };
const flow = (date, amount, direction = "deposit") => ({ date, amount, direction, currency: "TWD", status: "active" });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, `${a} != ${b}`);
test("cash deposits and withdrawals are not investment profit", () => {
  const r = performanceReport([row(config.start, 1000), row(config.end, 1400)], [flow("2026-09-06", 500), flow(config.end, 100, "withdrawal")], config);
  near(r.totalReturn, 0); near(r.profit, 0); near(r.netFlows, 400);
});
test("Dietz applies day-end weights and excludes opening-date contributions", () => {
  const r = performanceReport([row(config.start, 1000), row(config.end, 1625)], [flow(config.start, 1000), flow("2026-09-06", 500)], config);
  near(r.totalReturn, .1); near(r.profit, 125);
});
test("linked returns and drawdown use adjusted index, benchmark same dates", () => {
  const r = performanceReport([row(config.start, 100), row("2026-09-06", 120, 110), row(config.end, 96, 90)], [], config);
  near(r.totalReturn, -.04); near(r.maxDrawdown, -.2); near(r.benchmarkReturn, -.1);
  assert.deepEqual(r.benchmarkPoints.map(p => p.date), r.points.map(p => p.date));
});
test("missing confirmation snapshots FX and malformed records fail closed", () => {
  const rows = [row(config.start, 1000), row(config.end, 1000)];
  assert.throws(() => performanceReport(rows, [], { ...config, confirmed: false }));
  assert.throws(() => performanceReport([rows[0], { ...rows[1], complete: false }], [], config));
  assert.throws(() => performanceReport([rows[0], rows[0], rows[1]], [], config));
  assert.throws(() => performanceReport(rows, [{ ...flow(config.end, 10), currency: "USD" }], config));
  assert.throws(() => performanceReport(rows, [flow("garbage", 10)], config));
  assert.throws(() => performanceReport(rows, [], { ...config, start: "2026-02-30" }));
});
test("historical USD flow uses its recorded FX, never ending FX", () => {
  const rows = [row(config.start, 1000), { ...row(config.end, 1310), fx: { rate: 99 } }];
  const r = performanceReport(rows, [{ ...flow(config.end, 10), currency: "USD", fxRate: 31 }], config);
  near(r.totalReturn, 0);
  assert.throws(() => validateCashflow({ ...flow(config.end, "10"), currency: "USD" }, config.end));
});
test("no benchmark data produces null, not zero return", () => {
  const r = performanceReport([row(config.start, 1000), { ...row(config.end, 1100), benchmarks: {} }], [], config);
  assert.equal(r.benchmarkReturn, null); assert.equal(r.benchmarkPoints.length, 0);
});
const now = new Date("2026-09-17T04:00:00Z");
const option = { id: "synthetic", underlying: "TEST", status: "open", currency: "USD", expiry: "2026-10-16", kind: "C", strike: 100, side: "short", remainingContracts: 2, events: [{ date: "2026-09-01", action: "Sell" }] };
test("option marks require signed whole position and explicit confirmation", () => {
  const mark = validateOptionMark(option, "-120.25", true, now);
  near(optionValue(option, mark, now), -120.25);
  assert.throws(() => validateOptionMark(option, "120", true, now));
  assert.throws(() => validateOptionMark(option, "", true, now));
  assert.throws(() => validateOptionMark(option, "0", false, now));
  assert.throws(() => validateOptionMark({ ...option, expiry: "2026-02-30" }, "0", true, now));
  assert.throws(() => validateOptionMark({ ...option, status: "closed" }, "0", true, now));
});
test("mark becomes unusable on day position or events change", () => {
  const mark = validateOptionMark(option, "-100", true, now);
  assert.equal(optionValue(option, mark, new Date("2026-09-17T16:00:00Z")), null);
  assert.equal(optionValue({ ...option, remainingContracts: 1 }, mark, now), null);
  assert.equal(optionValue({ ...option, events: [] }, mark, now), null);
  assert.equal(optionIdentity(option), optionIdentity({ ...option, events: [{ action: "Sell", date: "2026-09-01" }] }));
});
test("snapshot subtracts option liability once and stores benchmark timestamps", () => {
  const base = { options: [option], optionMarks: { synthetic: validateOptionMark(option, "-100", true, now) },
    cashBalance: { balances: { TWD: 10000, USD: 0 }, confirmed: true, asOf: now.toISOString() },
    fx: { rate: 30, updatedAt: now.toISOString() }, benchmarks: { SPY: { price: 100, currency: "USD", priceAt: now.toISOString() } } };
  const result = valueSnapshot(base, now);
  assert.equal(result.totalAssetsTwd, 7000); assert.equal(result.optionValueTwd, -3000);
  assert.equal(result.benchmarks.SPY.valueTwd, 3000);
  assert.equal(valueSnapshot({ ...base, optionMarks: {} }, now).totalAssetsTwd, null);
  assert.equal(valueSnapshot({ ...base, fx: null }, now).totalAssetsTwd, null);
});
test("baseline validates original values and never assumes missing App position zero", () => {
  const b = validateBaseline({ symbol: "test", market: "US", shares: "2", cost: "100", pnl: "-5", asOf: "2026-09-17T03:00:00Z", confirmed: true }, now);
  assert.equal(b.symbol, "TEST");
  assert.equal(compareBaseline(b, [], now.toISOString()).metrics.shares.delta, null);
  const p = { symbol: "TEST", market: "US", shares: 3, totalCost: 110, unrealizedPnl: -10 };
  assert.equal(compareBaseline(b, [p], now.toISOString()).metrics.cost.delta, 10);
  assert.equal(compareBaseline(b, [p, p], now.toISOString()).metrics.cost.delta, null);
  assert.throws(() => validateBaseline({ ...b, shares: "", confirmed: true }, now));
});
