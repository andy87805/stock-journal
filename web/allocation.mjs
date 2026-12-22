// 配置相關的純計算：槓桿 ETF 換算、再平衡目標、單日價格變動。
// App 曝險頁／總覽與 MCP 連接器（mcp/）共用，改這裡兩邊一起生效。
import { canonicalSymbol } from "./symbol-aliases.mjs";

// 每日重設的槓桿 ETF → 標的與倍數。只收名稱已核對的（快照／嘉信持股檔的名稱：Direxion Daily TSLA Bull 2X、
// T-Rex 2X Long NVIDIA Daily、Leverage Shares 2x Long SPCX Daily、GraniteShares 2X Short NVDA Daily）。配錯會把曝險算到別檔上。
export const LEVERAGED = {
  "US:TSLL": { underlying: "TSLA", factor: 2 },
  "US:NVDX": { underlying: "NVDA", factor: 2 },
  "US:SPCH": { underlying: "SPCX", factor: 2 },
  // GraniteShares 2x Short NVDA Daily：放空，名目曝險為負
  "US:NVD": { underlying: "NVDA", factor: -2 },
};

const valid = (v) => typeof v === "number" && Number.isFinite(v);
const round = (v, d = 2) => (valid(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const pct = (part, whole) => (valid(part) && whole ? round((part / whole) * 100) : null);

// rows：[{ symbol, market, valueTwd }]（同一檔已合併）。
// 回傳有槓桿 ETF 的標的：直接持有、經槓桿 ETF 的名目曝險（市值 × 倍數）、合計，以及占持股市值的比例。
// 名目曝險只在當天成立：每日重設的槓桿 ETF 長期報酬不等於標的 × 倍數。
export function leveragedExposure(rows, totalTwd) {
  const out = new Map();
  const keyOf = (market, symbol) => `${market}:${canonicalSymbol(market, symbol)}`;
  for (const r of rows) {
    const lev = LEVERAGED[keyOf(r.market, r.symbol)];
    if (!lev || !valid(r.valueTwd)) continue;
    const key = keyOf(r.market, lev.underlying);
    const g = out.get(key) || { underlying: lev.underlying, market: r.market, directTwd: 0, viaLeveragedTwd: 0, sources: [] };
    g.viaLeveragedTwd += r.valueTwd * lev.factor;
    g.sources.push({ symbol: r.symbol, factor: lev.factor, valueTwd: round(r.valueTwd) });
    out.set(key, g);
  }
  for (const r of rows) {
    const g = out.get(keyOf(r.market, r.symbol));
    if (g && valid(r.valueTwd)) g.directTwd += r.valueTwd;
  }
  return [...out.values()]
    .map((g) => {
      const effective = g.directTwd + g.viaLeveragedTwd;
      return { ...g, directTwd: round(g.directTwd), viaLeveragedTwd: round(g.viaLeveragedTwd), effectiveTwd: round(effective),
        directPct: pct(g.directTwd, totalTwd), effectivePct: pct(effective, totalTwd) };
    })
    .sort((a, b) => b.effectiveTwd - a.effectiveTwd);
}

// ---------- 再平衡目標（users/{uid}/settings/targets） ----------

export const TARGET_GROUPS = { currency: ["TWD", "USD"], assetClass: ["ETF", "個股"] };
export const TARGET_LABELS = { currency: "幣別", assetClass: "資產類別" };

const parsePct = (raw, label) => {
  const text = String(raw ?? "").trim();
  if (text === "") return null;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`${label} 要是 0–100 的百分比。`);
  return n;
};

// 每組要嘛全空（不設目標），要嘛加總 100。
export function validateTargets(input, now = new Date()) {
  const out = { updatedAt: now.toISOString() };
  for (const [dim, keys] of Object.entries(TARGET_GROUPS)) {
    const values = Object.fromEntries(keys.map((k) => [k, parsePct(input?.[dim]?.[k], `${TARGET_LABELS[dim]} ${k}`)]));
    const filled = keys.filter((k) => values[k] !== null);
    if (!filled.length) { out[dim] = null; continue; }
    if (filled.length !== keys.length) throw new Error(`${TARGET_LABELS[dim]}目標要全部填寫，或全部留空。`);
    const sum = keys.reduce((s, k) => s + values[k], 0);
    if (Math.abs(sum - 100) > 0.01) throw new Error(`${TARGET_LABELS[dim]}目標加總要是 100%（目前 ${round(sum)}%）。`);
    out[dim] = values;
  }
  out.maxSymbolPct = parsePct(input?.maxSymbolPct, "單檔上限");
  const tol = parsePct(input?.tolerancePct, "容許偏離");
  out.tolerancePct = tol === null ? 5 : tol;
  if (!out.currency && !out.assetClass && out.maxSymbolPct === null) throw new Error("至少設定一組目標或單檔上限。");
  return out;
}

// groups：{ currency: { TWD: 台幣值 }, assetClass: {...}, symbol: {...} }，全部以新台幣計、分母是持股市值。
// diffTwd 為正代表超配（要減碼的金額），為負代表低配。
export function targetDeviations(targets, groups, totalTwd) {
  if (!targets || !totalTwd) return [];
  const tol = valid(targets.tolerancePct) ? targets.tolerancePct : 5;
  const rows = [];
  for (const dim of Object.keys(TARGET_GROUPS)) {
    const t = targets[dim];
    if (!t) continue;
    for (const key of TARGET_GROUPS[dim]) {
      const actual = groups[dim]?.[key] || 0;
      const actualPct = (actual / totalTwd) * 100;
      const diffPct = actualPct - t[key];
      rows.push({ dimension: dim, key, targetPct: t[key], actualPct: round(actualPct), diffPct: round(diffPct),
        diffTwd: round((diffPct / 100) * totalTwd, 0), status: Math.abs(diffPct) <= tol ? "ok" : diffPct > 0 ? "over" : "under" });
    }
  }
  if (valid(targets.maxSymbolPct)) {
    for (const [key, value] of Object.entries(groups.symbol || {})) {
      const actualPct = (value / totalTwd) * 100;
      if (actualPct > targets.maxSymbolPct) {
        rows.push({ dimension: "symbol", key, targetPct: targets.maxSymbolPct, actualPct: round(actualPct),
          diffPct: round(actualPct - targets.maxSymbolPct), diffTwd: round(((actualPct - targets.maxSymbolPct) / 100) * totalTwd, 0), status: "over" });
      }
    }
  }
  return rows;
}

// ---------- 單日價格變動 ----------

// 股票分割、合併：單價變成幾分之一，股數同時變成幾倍，市值幾乎沒變。這不是漲跌。
export const isSplit = (priceRatio, sharesRatio) =>
  (sharesRatio >= 1.4 || sharesRatio <= 0.72) && Math.abs(priceRatio * sharesRatio - 1) < 0.12;

// 以「前一份快照的每股價格」對比目前價格，只算兩邊都有的部位、用目前股數：
// 不含今天新買／賣出的部分、配息與入出金，美股用同一個匯率換算（不含匯率變動）。
// prev：assetSnapshots 文件；current：[{ symbol, market, currency, shares, marketValue }]
export function dailyPriceChange(prev, current, usdTwd) {
  if (!prev?.holdings?.length) return null;
  const keyOf = (h) => `${h.market}:${canonicalSymbol(h.market, h.symbol)}`;
  const prevPrice = new Map();
  const agg = new Map();
  for (const h of prev.holdings) {
    if (!valid(h.marketValue) || !valid(h.shares) || h.shares <= 0) continue;
    const a = agg.get(keyOf(h)) || { value: 0, shares: 0 };
    a.value += h.marketValue; a.shares += h.shares;
    agg.set(keyOf(h), a);
  }
  for (const [k, a] of agg) prevPrice.set(k, { price: a.value / a.shares, shares: a.shares });
  const toTwd = (v, c) => (c === "TWD" ? v : c === "USD" && valid(usdTwd) ? v * usdTwd : null);
  let change = 0, base = 0, covered = 0, skipped = 0;
  const nowAgg = new Map();
  for (const p of current) {
    if (!valid(p.marketValue) || !valid(p.shares) || p.shares <= 0) { skipped++; continue; }
    const a = nowAgg.get(keyOf(p)) || { value: 0, shares: 0, currency: p.currency };
    a.value += p.marketValue; a.shares += p.shares;
    nowAgg.set(keyOf(p), a);
  }
  for (const [k, a] of nowAgg) {
    const old = prevPrice.get(k), before = old?.price;
    if (!valid(before) || isSplit(a.value / a.shares / before, a.shares / old.shares)) { skipped++; continue; }
    const d = toTwd((a.value / a.shares - before) * a.shares, a.currency);
    const b = toTwd(before * a.shares, a.currency);
    if (d === null || b === null) { skipped++; continue; }
    change += d; base += b; covered++;
  }
  if (!covered) return null;
  return { since: prev.date || prev.id, changeTwd: round(change, 0), changePct: pct(change, base), covered, skipped };
}
