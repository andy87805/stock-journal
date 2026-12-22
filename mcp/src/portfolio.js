// 純計算，不碰網路：把 assetSnapshots 的一份快照整理成持股、曝險與週變化。
// 快照本身由 sync/snapshot_sync.py 用 App 同一套估值引擎算好，這裡只做分組與比例，
// 不重算成本或損益，避免連接器跟 App 顯示的數字對不起來。
import { isEtf, resolveSector } from "../../web/sectors.mjs";
import { canonicalSymbol, symbolVariants } from "../../web/symbol-aliases.mjs";
import { leveragedExposure, targetDeviations } from "../../web/allocation.mjs";

const DAY_MS = 86400000;
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const round = (v, digits = 2) => (v === null ? null : Math.round(v * 10 ** digits) / 10 ** digits);
const pct = (part, whole) => (part === null || !whole ? null : round((part / whole) * 100));

// names.sectors：symbolNames() 一併帶回的自動產業分類（key 同名稱）。
export const sectorOf = (symbol, market = "TW", names = {}) => {
  const keys = symbolVariants(market, symbol).map((v) => symbolKey(market, v));
  return resolveSector(symbol, keys.map((k) => names.sectors?.[k]).find(Boolean), keys.map((k) => names[k]).find(Boolean));
};
export const symbolKey = (market, symbol) => `${market}:${String(symbol ?? "").replace(/\//g, "-")}`;

// 與 sync/value_snapshot.mjs 相同的換算規則：只有 TWD 與有匯率的 USD 能換算，其他一律 null。
export function toTwd(amount, currency, fx) {
  const v = num(amount);
  if (v === null) return null;
  if (currency === "TWD") return v;
  if (currency === "USD" && num(fx?.rate) && fx.rate > 0) return v * fx.rate;
  return null;
}

const sumOrNull = (values) => (values.some((v) => v === null) ? null : values.reduce((s, v) => s + v, 0));

// 同一檔在不同券商的部位合併成一筆；曝險看的是「這檔股票佔多少」，不是帳戶。
export function buildHoldings(snapshot, names = {}) {
  const groups = new Map();
  for (const raw of snapshot.holdings || []) {
    // 舊快照可能把同一檔的不同寫法存成兩筆（BRKB / BRK/B），這裡合併
    const h = { ...raw, symbol: canonicalSymbol(raw.market, raw.symbol) };
    const key = symbolKey(h.market, h.symbol);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(h);
  }
  const rows = [];
  for (const [key, list] of groups) {
    const first = list[0];
    const name = symbolVariants(first.market, first.symbol).map((v) => names[symbolKey(first.market, v)]).find(Boolean) || null;
    const marketValue = sumOrNull(list.map((h) => num(h.marketValue)));
    const cost = sumOrNull(list.map((h) => num(h.cost)));
    const pnl = sumOrNull(list.map((h) => num(h.pnl)));
    // 跟 App 曝險頁一致：沒有有效現價時以成本暫代，但明確標示，不假裝是市值。
    const basis = marketValue !== null ? "marketValue" : cost !== null ? "cost" : null;
    const exposureNative = basis === "marketValue" ? marketValue : basis === "cost" ? cost : null;
    const priceTimes = list.map((h) => h.priceAt).filter(Boolean).sort();
    rows.push({
      symbol: first.symbol,
      name,
      market: first.market,
      currency: first.currency,
      brokers: [...new Set(list.map((h) => h.broker).filter(Boolean))],
      sector: sectorOf(first.symbol, first.market, names),
      // App 的 isEtf 只認得少數美股 ETF；嘉信匯入的名稱多半帶 "ETF"，用來補判斷。
      assetClass: isEtf(first.symbol, first.market) || /ETF\b/i.test(name || "") ? "ETF" : "個股",
      shares: round(sumOrNull(list.map((h) => num(h.shares))), 6),
      cost: round(cost),
      marketValue: round(marketValue),
      unrealizedPnl: round(pnl),
      unrealizedPnlPct: pnl !== null && cost ? round((pnl / cost) * 100) : null,
      priceAt: priceTimes.at(-1) || null,
      exposureBasis: basis,
      exposureTwd: round(toTwd(exposureNative, first.currency, snapshot.fx)),
    });
  }
  const total = rows.reduce((s, r) => s + (r.exposureTwd ?? 0), 0);
  for (const r of rows) r.weightPct = pct(r.exposureTwd, total);
  return rows.sort((a, b) => (b.exposureTwd ?? -1) - (a.exposureTwd ?? -1));
}

function cashRows(snapshot) {
  const balances = snapshot.cash?.balances;
  if (!balances) return [];
  return Object.entries(balances)
    .filter(([, v]) => num(v) !== null)
    .map(([currency, amount]) => ({ currency, amount, amountTwd: round(toTwd(amount, currency, snapshot.fx)) }));
}

export function snapshotMeta(snapshot, now = new Date()) {
  const captured = new Date(snapshot.capturedAt);
  return {
    date: snapshot.date ?? null,
    capturedAt: snapshot.capturedAt ?? null,
    ageDays: Number.isFinite(+captured) ? round((+now - +captured) / DAY_MS, 1) : null,
    schemaVersion: snapshot.schemaVersion ?? null,
    complete: snapshot.complete === true,
    holdingsComplete: snapshot.holdingsComplete === true,
    issues: snapshot.issues || [],
    fx: snapshot.fx ? { usdTwd: snapshot.fx.rate, updatedAt: snapshot.fx.updatedAt } : null,
  };
}

export function portfolioSummary(snapshot, names = {}, now = new Date()) {
  const holdings = buildHoldings(snapshot, names);
  return {
    ...snapshotMeta(snapshot, now),
    totals: {
      knownHoldingsValueTwd: round(num(snapshot.knownHoldingsValueTwd)),
      cashValueTwd: round(num(snapshot.cashValueTwd)),
      optionValueTwd: round(num(snapshot.optionValueTwd)),
      totalAssetsTwd: round(num(snapshot.totalAssetsTwd)),
    },
    holdings,
    cash: cashRows(snapshot),
    cashAsOf: snapshot.cash?.asOf ?? null,
    openOptions: (snapshot.options || []).map((o) => ({
      id: o.id,
      currency: o.currency,
      marketValue: round(num(o.marketValue)),
      marketValueTwd: round(toTwd(o.marketValue, o.currency, snapshot.fx)),
    })),
    benchmarks: Object.fromEntries(
      Object.entries(snapshot.benchmarks || {}).map(([k, b]) => [k, { price: b.price, currency: b.currency, priceAt: b.priceAt }]),
    ),
    notes: [
      "金額單位：holdings 的 cost/marketValue/unrealizedPnl 是原幣；欄位名稱含 Twd 的是依快照匯率換算的新台幣。",
      "exposureBasis 為 cost 代表該檔快照當下沒有有效現價，以成本暫代市值。",
      "complete=false 時 totalAssetsTwd 為 null，代表資料不完整，不能當成總資產或拿來算報酬率。",
    ],
  };
}

const DIMENSIONS = {
  symbol: (h) => h.symbol,
  sector: (h) => h.sector,
  currency: (h) => h.currency,
  market: (h) => h.market,
  assetClass: (h) => h.assetClass,
};

function group(holdings, keyOf, total) {
  const map = new Map();
  for (const h of holdings) {
    if (h.exposureTwd === null) continue;
    const key = keyOf(h);
    const g = map.get(key) || { key, valueTwd: 0, symbols: [] };
    g.valueTwd += h.exposureTwd;
    g.symbols.push(h.symbol);
    map.set(key, g);
  }
  return [...map.values()]
    .map((g) => ({ ...g, valueTwd: round(g.valueTwd), weightPct: pct(g.valueTwd, total) }))
    .sort((a, b) => b.valueTwd - a.valueTwd);
}

export function exposureReport(snapshot, names = {}, now = new Date(), { targets = null } = {}) {
  const holdings = buildHoldings(snapshot, names);
  const valued = holdings.filter((h) => h.exposureTwd !== null && h.exposureTwd > 0);
  const holdingsTotal = valued.reduce((s, h) => s + h.exposureTwd, 0);
  const weights = valued.map((h) => h.exposureTwd / holdingsTotal).sort((a, b) => b - a);
  const hhi = weights.reduce((s, w) => s + w * w, 0);
  const topN = (n) => round(weights.slice(0, n).reduce((s, w) => s + w, 0) * 100);

  // 含現金與選擇權的整體配置：只有現金與選擇權都能換算時才給，不拿缺值當零。
  const cash = cashRows(snapshot);
  const cashTwd = cash.length && cash.every((c) => c.amountTwd !== null) ? cash.reduce((s, c) => s + c.amountTwd, 0) : null;
  const optionTwd = (snapshot.options || []).length ? num(snapshot.optionValueTwd) : 0;
  let overall = null;
  if (cashTwd !== null && optionTwd !== null) {
    const base = holdingsTotal + cashTwd + optionTwd;
    overall = {
      totalTwd: round(base),
      rows: [
        ...group(holdings, DIMENSIONS.assetClass, base),
        ...cash.map((c) => ({ key: `現金 ${c.currency}`, valueTwd: c.amountTwd, weightPct: pct(c.amountTwd, base) })),
        ...(optionTwd ? [{ key: "選擇權（淨市值）", valueTwd: round(optionTwd), weightPct: pct(optionTwd, base) }] : []),
      ],
    };
  }

  // 槓桿 ETF 換算後的標的曝險，與使用者在 App 設定的配置目標（分母同樣是持股市值）
  const rows = valued.map((h) => ({ symbol: h.symbol, market: h.market, valueTwd: h.exposureTwd }));
  const groups = { currency: {}, assetClass: {}, symbol: {} };
  for (const h of valued) {
    groups.currency[h.currency] = (groups.currency[h.currency] || 0) + h.exposureTwd;
    groups.assetClass[h.assetClass] = (groups.assetClass[h.assetClass] || 0) + h.exposureTwd;
    groups.symbol[symbolKey(h.market, h.symbol)] = h.exposureTwd;
  }

  return {
    ...snapshotMeta(snapshot, now),
    holdingsTotalTwd: round(holdingsTotal),
    leveragedExposure: leveragedExposure(rows, holdingsTotal),
    targets: targets
      ? { currency: targets.currency ?? null, assetClass: targets.assetClass ?? null, maxSymbolPct: targets.maxSymbolPct ?? null,
          tolerancePct: targets.tolerancePct ?? 5, updatedAt: targets.updatedAt ?? null,
          deviations: targetDeviations(targets, groups, holdingsTotal) }
      : null,
    byDimension: Object.fromEntries(Object.entries(DIMENSIONS).map(([k, f]) => [k, group(holdings, f, holdingsTotal)])),
    concentration: {
      positions: valued.length,
      top1Pct: topN(1),
      top3Pct: topN(3),
      top5Pct: topN(5),
      hhi: round(hhi, 4),
      effectivePositions: hhi ? round(1 / hhi, 1) : null,
    },
    overallAllocation: overall,
    costBasedPositions: holdings.filter((h) => h.exposureBasis === "cost").map((h) => h.symbol),
    unvaluedPositions: holdings.filter((h) => h.exposureTwd === null).map((h) => h.symbol),
    notes: [
      "byDimension 的比例以「持股」為分母（不含現金、選擇權）；overallAllocation 才含現金與選擇權，資料不足時為 null。",
      "產業分類：App 內建對照表優先，其次是同步腳本寫入的 TWSE 產業別／Finnhub 產業，都沒有歸在「未分類」。",
      "leveragedExposure：槓桿 ETF 市值 × 倍數加回標的的名目曝險，只代表當天的敏感度，長期報酬不等於標的 × 倍數。",
      "targets 為 null 代表使用者還沒在 App 設定配置目標；deviations 的 diffTwd 為正是超配（約需減碼的金額），為負是低配。",
    ],
  };
}

// 找出不晚於 target 的最近一份快照（日期字串 YYYY-MM-DD 可直接比大小）。
export function snapshotOnOrBefore(snapshots, targetDate) {
  return [...snapshots].filter((s) => s.date <= targetDate).sort((a, b) => (a.date < b.date ? 1 : -1))[0] || null;
}

export function compareSnapshots(older, newer, names = {}) {
  const before = new Map(buildHoldings(older, names).map((h) => [symbolKey(h.market, h.symbol), h]));
  const after = new Map(buildHoldings(newer, names).map((h) => [symbolKey(h.market, h.symbol), h]));
  const keys = new Set([...before.keys(), ...after.keys()]);
  const changes = [];
  for (const key of keys) {
    const a = before.get(key);
    const b = after.get(key);
    const h = b || a;
    const status = !a ? "新建倉" : !b ? "已出清" : a.shares !== b.shares ? (b.shares > a.shares ? "加碼" : "減碼") : "股數不變";
    changes.push({
      symbol: h.symbol,
      name: h.name,
      market: h.market,
      status,
      sharesBefore: a?.shares ?? 0,
      sharesAfter: b?.shares ?? 0,
      weightPctBefore: a?.weightPct ?? 0,
      weightPctAfter: b?.weightPct ?? 0,
      weightChangePct: round((b?.weightPct ?? 0) - (a?.weightPct ?? 0)),
      valueTwdBefore: a?.exposureTwd ?? null,
      valueTwdAfter: b?.exposureTwd ?? null,
    });
  }
  changes.sort((x, y) => Math.abs(y.weightChangePct ?? 0) - Math.abs(x.weightChangePct ?? 0));
  const total = (s) => num(s.totalAssetsTwd);
  return {
    from: older.date,
    to: newer.date,
    totalAssetsTwd: { from: total(older), to: total(newer) },
    knownHoldingsValueTwd: { from: round(num(older.knownHoldingsValueTwd)), to: round(num(newer.knownHoldingsValueTwd)) },
    bothComplete: older.complete === true && newer.complete === true,
    changes,
    notes: ["價值變化同時包含價格波動與買賣，也包含外部入金/出金，不是報酬率。"],
  };
}

export function historyRows(snapshots) {
  return [...snapshots]
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .map((s) => ({
      date: s.date,
      complete: s.complete === true,
      totalAssetsTwd: round(num(s.totalAssetsTwd)),
      knownHoldingsValueTwd: round(num(s.knownHoldingsValueTwd)),
      cashValueTwd: round(num(s.cashValueTwd)),
      positions: new Set((s.holdings || []).map((h) => symbolKey(h.market, h.symbol))).size,
    }));
}
