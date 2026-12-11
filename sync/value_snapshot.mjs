import fs from "node:fs";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { cashForSnapshot, cashActivity } from "../web/cash-balance.mjs";
import { optionValue } from "../web/option-marks.mjs";
import { canonicalSymbol } from "../web/symbol-aliases.mjs";

// Reuse the PWA accounting engine; fail if its extraction boundaries change.
const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const start = source.indexOf("function computeBook(");
const end = source.indexOf("function quoteFor(", start);
if (start < 0 || end < start) throw Error("Accounting engine not found");
const engine = source.slice(start, end);
const valid = v => typeof v === "number" && Number.isFinite(v);
export function valueSnapshot(data, now = new Date()) {
  const context = vm.createContext({ Date, DAY_MS: 86400000, positionKey: t => t.market + ":" + t.symbol });
  vm.runInContext(engine, context);
  const issues = [];
  // 同一檔的不同寫法先合併，跟 App 的 normalizeTrade 一致
  const trades = (data.trades || []).map(t => ({ ...t, symbol: canonicalSymbol(t.market || "TW", t.symbol), tradeDate: new Date(t.tradeDate) }));
  if (trades.some(t => !Number.isFinite(+t.tradeDate) || +t.tradeDate > +now)) throw Error("Invalid trade date");
  const book = context.computeBook(trades);
  issues.push(...book.issues.map(i => i.symbol + ":" + i.message));
  const fresh = date => { const age = +now - +new Date(date); return Number.isFinite(age) && age >= -300000 && age <= 4 * 86400000; };
  const holdings = [];
  for (const p of data.positions || []) {
    const usable = fresh(p.syncedAt) && valid(p.shares) && p.shares >= 0 && valid(p.lastPrice) && p.lastPrice > 0;
    holdings.push({ symbol: p.symbol, market: p.market, currency: p.currency, broker: p.broker,
      shares: valid(p.shares) ? p.shares : null, cost: valid(p.totalCost) ? p.totalCost : null,
      marketValue: usable ? p.shares * p.lastPrice : null,
      pnl: usable && valid(p.unrealizedPnl) ? p.unrealizedPnl : null, priceAt: p.syncedAt || null });
  }
  for (const p of book.positions) {
    const key = p.market + ":" + p.symbol.replaceAll("/", "-");
    const q = [data.personalQuotes?.[key], data.quotes?.[key]].find(q => q && fresh(q.updatedAt) && valid(q.price) && q.price > 0);
    const cost = p.shares * p.avgCost;
    holdings.push({ symbol: p.symbol, market: p.market, currency: p.currency, broker: p.broker,
      shares: p.shares, cost, marketValue: q ? p.shares * q.price : null,
      pnl: q ? p.shares * q.price - cost : null, priceAt: q?.updatedAt || null });
  }
  const options = (data.options || []).filter(o => o.status === "open").map(o => ({
    id: o.id, currency: o.currency, marketValue: optionValue(o, data.optionMarks?.[o.id], now),
  }));
  if (options.some(o => o.marketValue === null)) issues.push("未平倉選擇權缺少當日確認市值或結算紀錄");
  if (holdings.some(p => p.marketValue === null)) issues.push("部分持股缺少有效現價或同步時間");
  if (holdings.some(p => p.cost === null)) issues.push("部分持股缺少成本");
  const fx = data.fx && fresh(data.fx.updatedAt) && valid(data.fx.rate) && data.fx.rate > 0 ? data.fx : null;
  const convert = (amount, currency) => currency === "TWD" ? amount : currency === "USD" && fx ? amount * fx.rate : null;
  const values = holdings.map(p => p.marketValue === null ? null : convert(p.marketValue, p.currency));
  const optionValues = options.map(o => o.marketValue === null ? null : convert(o.marketValue, o.currency));
  if (optionValues.some(v => v === null)) issues.push("選擇權市值或換算匯率不完整");
  if (values.some(v => v === null)) issues.push("估值或匯率不完整");
  // Cash is not inferred from trade proceeds or settlements.
  const cash = cashForSnapshot(data.cashBalance, now, { brokerCash: data.brokerCash || null, activity: cashActivity(data) });
  if (!cash) issues.push("缺少可用的現金餘額（手動確認超過 31 天、確認後有交易或配息，或永豐自動餘額未更新），非完整總資產");
  const cashTwd = cash ? (cash.balances.USD === 0 ? cash.balances.TWD : fx ? cash.balances.TWD + cash.balances.USD * fx.rate : null) : null;
  if (cash && cashTwd === null) issues.push("現金換算缺少有效匯率");
  if ((data.positions || []).some(p => p.cond && p.cond !== "Cash")) issues.push("融資融券負債與擔保品尚未完整估值");
  const known = values.reduce((sum, v) => sum + (v ?? 0), 0);
  const optionTotal = optionValues.every(v => v !== null) ? optionValues.reduce((s, v) => s + v, 0) : null;
  const complete = issues.length === 0 && cashTwd !== null;
  const benchmarks = {};
  for (const [key, q] of Object.entries(data.benchmarks || {})) {
    const valueTwd = q && fresh(q.priceAt) && valid(q.price) && q.price > 0 ? convert(q.price, q.currency) : null;
    if (valueTwd !== null) benchmarks[key] = { ...q, valueTwd };
  }
  return { schemaVersion: 3, capturedAt: now.toISOString(), holdings, cash, options, optionValueTwd: optionTotal, benchmarks,
    fx: fx ? { rate: fx.rate, updatedAt: fx.updatedAt, base: "USD", quote: "TWD" } : null,
    knownHoldingsValueTwd: known,
    holdingsComplete: values.every(v => v !== null) && book.issues.length === 0,
    cashValueTwd: cashTwd, totalAssetsTwd: complete ? known + cashTwd + optionTotal : null, complete, issues: [...new Set(issues)] };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(JSON.stringify(valueSnapshot(JSON.parse(fs.readFileSync(0, "utf8"))))); }
  catch { process.stderr.write("Snapshot valuation failed; no private data logged\n"); process.exitCode = 1; }
}
