import test from "node:test";
import assert from "node:assert/strict";
import { pnlGeometry } from "../web/pnl-view.mjs";

test("P&L geometry retains negative values and source data unchanged", () => {
  const points = [{value:100,period:100},{value:60,period:-40},{value:200,period:140}];
  const original = JSON.stringify(points);
  const cumulative = pnlGeometry(points);
  const period = pnlGeometry(points, "period");
  assert.deepEqual(cumulative.values,[100,60,200]);
  assert.deepEqual(period.values,[100,-40,140]);
  assert.ok(period.coords[1].y>period.zero);
  assert.ok(period.coords[0].y<period.zero);
  assert.equal(JSON.stringify(points),original);
});
test("single flat all-negative and tiny P&L produce finite in-frame geometry", () => {
  for(const values of [[0],[100],[-100], [0,0,0],[-10,-20,-30],[.001,.002,.001]]) {
    const chart=pnlGeometry(values.map(value=>({value,period:value})));
    for(const p of chart.coords) {
      assert.ok(Number.isFinite(p.x)&&Number.isFinite(p.y));
      assert.ok(p.x>=68&&p.x<=688&&p.y>=22&&p.y<=334);
    }
    assert.ok(chart.zero>=22&&chart.zero<=334);
  }
});
test("missing or invalid P&L never becomes a fabricated zero", () => {
  for(const points of [[],[{value:null,period:0}],[{value:1,period:NaN}],[{value:Infinity,period:1}]]) assert.equal(pnlGeometry(points),null);
});
