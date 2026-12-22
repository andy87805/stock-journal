import test from "node:test";
import assert from "node:assert/strict";
import { groupHoldings, buildDays, eventsByDay, pickTiles, tileLayout, shade, curvePoints, smoothPath, priceIndex, taipeiDate, monthCells, monthsWithDays, realizedByMonth, thousands } from "../web/motion.mjs";

const tw = (symbol, shares, price, extra = {}) => ({ symbol, market: "TW", currency: "TWD", shares, cost: shares * 10, marketValue: price === null ? null : shares * price, ...extra });
const us = (symbol, shares, price) => ({ symbol, market: "US", currency: "USD", shares, cost: shares * 10, marketValue: shares * price });
const snap = (date, holdings, rate = 30) => ({ date, holdings, fx: rate ? { rate } : null });
const now = new Date("2026-12-22T04:00:00Z");

test("同一檔跨券商與不同寫法合併；一部分缺市值就整檔視為沒有現價", () => {
  const g = groupHoldings([us("BRK/B", 1, 500), us("BRKB", 2, 500), tw("0050", 10, 100), tw("0050", 5, null)]);
  assert.equal(g.size, 2);
  assert.equal(g.get("US:BRK/B").shares, 3);
  assert.equal(g.get("US:BRK/B").price, 500);
  assert.equal(g.get("TW:0050").value, null);
  assert.equal(g.get("TW:0050").price, null);
});

test("每天的漲跌只算價格，不含買賣與匯率", () => {
  const days = buildDays({ now, rate: 33, snapshots: [snap("2026-12-18", [tw("A", 10, 100), us("X", 1, 100)], 30)],
    live: [tw("A", 20, 110), us("X", 1, 100)] });
  assert.equal(days.length, 2);
  assert.equal(days[0].changeTwd, null);
  assert.equal(days[1].since, "2026-12-18");
  assert.equal(days[1].changeTwd, 200); // 20 股 × 漲 10 元；匯率 30→33 不算
  assert.equal(days[1].totalTwd, 2200 + 3300);
  assert.equal(days[1].date, taipeiDate(now));
  assert.ok(Math.abs(days[1].items.get("TW:A").pct - 10) < 1e-9);
  assert.equal(days[1].items.get("US:X").pct, 0);
});

test("價格沒動的日子併進前一天，保留前一天的日期與漲跌；數量改用最新的", () => {
  const days = buildDays({ now, snapshots: [snap("2026-12-17", [tw("A", 10, 100)]), snap("2026-12-18", [tw("A", 10, 105)]), snap("2026-12-20", [tw("A", 10, 105)])],
    live: [tw("A", 12, 105)] });
  assert.deepEqual(days.map((d) => d.date), ["2026-12-17", "2026-12-18"]);
  assert.equal(days[1].live, true);
  assert.equal(days[1].totalTwd, 12 * 105);
  assert.equal(days[1].since, "2026-12-17");
  assert.equal(days[1].changeTwd, 60);
});

test("沒有匯率的快照略過；目前資料沒有匯率時美股列為沒算進去，不當成零", () => {
  const days = buildDays({ now, rate: null, snapshots: [snap("2026-12-18", [tw("A", 1, 100), us("X", 1, 100)], null)], live: [tw("A", 1, 100), us("X", 1, 100)] });
  assert.equal(days.length, 1);
  assert.equal(days[0].totalTwd, 100);
  assert.equal(days[0].missing, 1);
  assert.equal(days[0].items.get("US:X").valueTwd, null);
});

test("分割造成的倍數跳動不當成漲跌；當天的快照由目前資料取代；沒有持股時沒有日子", () => {
  const days = buildDays({ now, snapshots: [snap("2026-12-18", [tw("A", 1, 100), tw("B", 1, 50)]), snap("2026-12-22", [tw("A", 1, 1)])], live: [tw("A", 4, 25), tw("B", 1, 51)] });
  assert.equal(days.length, 2);
  assert.equal(days[1].items.get("TW:A").pct, null);
  assert.equal(days[1].changeTwd, 1);
  assert.equal(days[1].skipped, 1);
  assert.deepEqual(buildDays({ now }), []);
});

test("交易歸到不早於交易日的第一天，之後的歸最後一天，更早的不顯示", () => {
  const days = [{ date: "2026-12-16" }, { date: "2026-12-18" }, { date: "2026-12-21" }];
  const e = (date) => ({ date });
  const got = eventsByDay(days, [e("2026-12-10"), e("2026-12-16"), e("2026-12-17"), e("2026-12-19"), e("2026-12-22"), e(null), { date: new Date(2026, 11, 18) }]);
  assert.deepEqual(got.map((x) => x.length), [1, 2, 2]);
});

test("色塊填滿整個區域、不重疊，最小尺寸有下限", () => {
  for (let n = 1; n <= 10; n++) {
    const boxes = tileLayout(Array.from({ length: n }, (_, i) => 1000 / (i + 1) ** 2), 350, 334);
    assert.equal(boxes.length, n);
    assert.ok(Math.abs(boxes.reduce((a, b) => a + b.w * b.h, 0) - 350 * 334) < 1);
    for (const b of boxes) assert.ok(b.h >= 49.9 && b.w >= 63.9 && b.x + b.w <= 350.01 && b.y + b.h <= 334.01, JSON.stringify([n, b]));
  }
  assert.deepEqual(tileLayout([], 350, 334), []);
  assert.ok(tileLayout([0, 0], 350, 334).every((b) => Number.isFinite(b.w) && Number.isFinite(b.h)));
});

test("取前九檔，其餘收進其他；十檔時全部放得下", () => {
  const day = (n) => ({ items: groupHoldings(Array.from({ length: n }, (_, i) => tw("S" + i, 1, i + 1))) });
  const prep = (d) => { for (const g of d.items.values()) g.valueTwd = g.value; return d; };
  assert.equal(pickTiles(prep(day(10))).keys.length, 10);
  const p = pickTiles(prep(day(42)));
  assert.equal(p.keys.length, 9);
  assert.equal(p.rest.length, 33);
  assert.equal(p.keys[0], "TW:S41");
});

test("色階、曲線與單檔走勢", () => {
  assert.deepEqual([null, 0, 0.3, 0.7, 2, -0.3, -1, -3].map((v) => shade(v)), ["z", "z", "u1", "u2", "u3", "d1", "d2", "d3"]);
  assert.ok(curvePoints([5, 5], 100, 50).every((p) => p[1] === 25));
  assert.match(smoothPath(curvePoints([1, 2, 3], 100, 50)), /^M0\.0 44\.0C/);
  assert.equal(smoothPath([]), "");
  const days = buildDays({ now, snapshots: [snap("2026-12-17", [tw("A", 1, 100)]), snap("2026-12-18", [tw("A", 1, 110)])], live: [tw("A", 1, 99)] });
  assert.deepEqual(priceIndex(days, "TW:A").map((v) => Math.round(v)), [100, 110, 99]);
  assert.deepEqual(priceIndex(days, "TW:NONE"), []);
});

test("前一天有價、這天抓不到的檔數要標出來", () => {
  const days = buildDays({ now, snapshots: [snap("2026-12-18", [tw("A", 1, 100), tw("B", 1, 50)])], live: [tw("A", 1, 101), tw("B", 1, null)] });
  assert.equal(days[1].lost, 1);
  assert.equal(days[1].changeTwd, 1);
  assert.equal(days[0].lost, 0);
});

test("月曆從星期一開始，週末有資料才多一欄；月份清單包含本月", () => {
  const d = (date, changeTwd = 1) => ({ date, changeTwd });
  const a = monthCells([d("2026-12-22")], 2026, 12);
  assert.equal(a.columns, 5);
  assert.deepEqual([a.cells[0].n, a.cells[0].col, a.cells.length], [1, 2, 23]);
  assert.equal(a.cells.find((c) => c.n === 22).day.date, "2026-12-22");
  assert.equal(monthCells([d("2026-12-19")], 2026, 12).columns, 6);
  assert.equal(monthCells([], 2028, 2).cells.at(-1).n, 29);
  assert.deepEqual(monthsWithDays([d("2026-10-03"), d("2026-11-01", null)], now), ["2026-12", "2026-10"]);
});

test("每月已實現：換不成台幣的另外計數；千元寫法", () => {
  const lot = (m, pnl, currency = "TWD", y = 2026) => ({ sellDate: new Date(y, m - 1, 5), pnl, currency });
  const r = realizedByMonth([lot(1, 100), lot(1, -30), lot(12, 5, "USD"), lot(3, 9, "TWD", 2025)], 2026, (v, c) => (c === "TWD" ? v : null));
  assert.equal(r.months[0], 70);
  assert.deepEqual([r.total, r.skipped, r.count], [70, 1, 2]);
  assert.deepEqual([thousands(46559), thousands(-134200), thousands(20), thousands(0)], ["+46.6", "−134", "0.0", "0.0"]);
});

test("股票分割不算漲跌：單價減半、股數變兩倍，總變動只算其他檔", () => {
  const days = buildDays({ now, snapshots: [snap("2026-12-18", [tw("A", 10, 100), tw("B", 1, 50)])], live: [tw("A", 20, 50.5), tw("B", 1, 51)] });
  const last = days.at(-1);
  assert.equal(last.items.get("TW:A").pct, null);
  assert.equal(Math.round(last.changeTwd), 1);
  // 真的跌一半、股數沒變，照樣算跌
  const crash = buildDays({ now, snapshots: [snap("2026-12-18", [tw("A", 10, 1000)])], live: [tw("A", 10, 500)] });
  assert.equal(crash.at(-1).items.get("TW:A").pct, -50);
});
