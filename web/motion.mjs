// 新版手機畫面的純計算：每天的持股市值與漲跌、色塊排版、走勢曲線。不碰畫面，方便測試。
import { canonicalSymbol } from "./symbol-aliases.mjs";
import { dailyPriceChange, isSplit } from "./allocation.mjs";

const valid = (v) => typeof v === "number" && Number.isFinite(v);
export const holdingKey = (market, symbol) => `${market}:${canonicalSymbol(market, symbol)}`;

// 台灣日期（YYYY-MM-DD）；快照以台灣日期命名，「今天」也要用同一個時區判斷
export const taipeiDate = (d = new Date()) => new Date(+d + 8 * 3600000).toISOString().slice(0, 10);

// 同一檔在不同券商合併成一筆。任何一部分缺市值，整檔就是「沒有現價」，不拿半套數字當市值。
export function groupHoldings(rows = []) {
  const out = new Map();
  for (const r of rows) {
    if (valid(r.shares) && r.shares <= 0) continue;
    const key = holdingKey(r.market, r.symbol);
    const g = out.get(key) || { key, symbol: canonicalSymbol(r.market, r.symbol), market: r.market, currency: r.currency, shares: 0, cost: 0, value: 0, parts: [] };
    g.shares = g.shares === null || !valid(r.shares) ? null : g.shares + r.shares;
    g.cost = g.cost === null || !valid(r.cost) ? null : g.cost + r.cost;
    g.value = g.value === null || !valid(r.marketValue) ? null : g.value + r.marketValue;
    g.parts.push(r);
    out.set(key, g);
  }
  for (const g of out.values()) g.price = valid(g.value) && g.shares > 0 ? g.value / g.shares : null;
  return out;
}

// 分割、合併會讓單價一次變成好幾倍或幾分之一；那不是漲跌，寧可顯示「—」
const plausible = (ratio) => ratio > 0.4 && ratio < 2.5;

// snapshots：每日快照（舊到新）；live：App 目前的持股（同欄位，成本為 cost）。
// 回傳舊到新的日子，最後一天一定是目前資料。每天：
//   totalTwd  有現價且換得成台幣的持股市值；missing 是沒算進去的檔數
//   changeTwd / changePct  跟前一天比的「價格」變動：不含當天買賣與匯率，沒有前一天就是 null
//   items  Map(key → { value(原幣), valueTwd, price, pct, shares, ... })
export function buildDays({ snapshots = [], live = [], rate = null, now = new Date(), limit = 30 } = {}) {
  const today = taipeiDate(now);
  const sources = snapshots.filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s?.date || "") && s.date < today && s.holdings?.length)
    .map((s) => ({ date: s.date, rows: s.holdings, rate: valid(s.fx?.rate) ? s.fx.rate : null, live: false }));
  if (live.length) sources.push({ date: today, rows: live, rate, live: true });

  const days = [];
  for (const src of sources) {
    const items = groupHoldings(src.rows);
    // 有美股卻沒有匯率的快照換不成台幣，畫進走勢會變成假的大跌，整天略過（目前資料除外，另外提示）
    const needsFx = [...items.values()].some((g) => g.currency === "USD" && valid(g.value));
    if (!src.live && needsFx && !src.rate) continue;
    let total = 0, missing = 0;
    for (const g of items.values()) {
      g.valueTwd = !valid(g.value) ? null : g.currency === "TWD" ? g.value : g.currency === "USD" && src.rate ? g.value * src.rate : null;
      if (g.valueTwd === null) missing++; else total += g.valueTwd;
      g.pct = null;
    }
    if (!src.live && total <= 0) continue;
    const prev = days.at(-1);
    // 前一天有價、這天沒有：市值會少一塊，不是真的跌，要讓畫面能說清楚
    const lost = prev ? [...items.values()].filter((g) => g.valueTwd === null && valid(prev.items.get(g.key)?.valueTwd)).length : 0;
    const day = { lost, date: src.date, live: src.live, rate: src.rate, rows: src.rows, items, totalTwd: total, missing, since: null, changeTwd: null, changePct: null, covered: 0, skipped: 0 };
    if (prev) {
      compare(day, prev);
      // 價格完全沒動（週末、休市、同一輪同步的重複資料）：併進前一天，日期與漲跌維持前一天的
      if (!day.moved) {
        const before = days.at(-2);
        const merged = { ...day, date: prev.date, since: null, changeTwd: null, changePct: null, covered: 0, skipped: 0 };
        for (const g of merged.items.values()) g.pct = null;
        if (before) compare(merged, before);
        days[days.length - 1] = merged;
        continue;
      }
    }
    days.push(day);
  }
  return days.slice(-limit);
}

function compare(day, prev) {
  day.since = prev.date;
  day.moved = false;
  const usable = [];
  for (const g of day.items.values()) {
    const old = prev.items.get(g.key), before = old?.price;
    if (!valid(before) || !valid(g.price) || before <= 0) continue;
    const ratio = g.price / before;
    if (Math.abs(ratio - 1) > 1e-6) day.moved = true;
    if (!plausible(ratio) || isSplit(ratio, g.shares / old.shares)) continue;
    g.pct = (ratio - 1) * 100;
    usable.push(g);
  }
  // 新增、出清持股也算這天有變化，不能併掉
  if (day.items.size !== prev.items.size || [...day.items.keys()].some((k) => !prev.items.has(k))) day.moved = true;
  const change = dailyPriceChange({ date: prev.date, holdings: prev.rows }, usable.flatMap((g) => g.parts), day.rate);
  if (!change) return;
  day.changeTwd = change.changeTwd;
  day.changePct = change.changePct;
  day.covered = change.covered;
  day.skipped = day.items.size - change.covered;
}

// 每筆交易歸到「第一個不早於交易日的那天」；比最後一天還晚的歸最後一天，比第一天早的不顯示
export function eventsByDay(days, events, dateOf = (e) => e.date) {
  const out = days.map(() => []);
  if (!days.length) return out;
  for (const e of events) {
    const d = dateOf(e);
    if (!d) continue;
    const key = typeof d === "string" ? d.slice(0, 10) : localDate(d);
    if (key < days[0].date) continue;
    let i = days.findIndex((day) => day.date >= key);
    if (i < 0) i = days.length - 1;
    out[i].push(e);
  }
  return out;
}
const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/* ---------- 色塊 ---------- */

const ROWS = { 1: [1], 2: [2], 3: [1, 2], 4: [2, 2], 5: [2, 3], 6: [2, 2, 2], 7: [2, 2, 3], 8: [2, 3, 3], 9: [2, 3, 4], 10: [2, 3, 2, 3] };
export const MAX_TILES = 9;

// 固定哪幾檔放在哪一列（由最新一天決定），換日期時每塊只伸縮、不亂跳
export function pickTiles(day, max = MAX_TILES) {
  const ranked = [...day.items.values()].filter((g) => g.valueTwd > 0).sort((a, b) => b.valueTwd - a.valueTwd);
  // 剛好多一檔時直接放進去，不為了一檔另開「其他」
  const top = ranked.length <= max + 1 ? ranked : ranked.slice(0, max);
  return { keys: top.map((g) => g.key), rest: ranked.slice(top.length).map((g) => g.key) };
}

export function tileLayout(values, width, height, { minRow = 50, minCol = 64 } = {}) {
  const groups = ROWS[values.length];
  if (!groups) return [];
  const nums = values.map((v) => Math.max(v || 0, 0));
  const total = nums.reduce((a, v) => a + v, 0) || 1;
  const rows = [];
  let at = 0;
  for (const n of groups) { rows.push(nums.slice(at, at + n)); at += n; }
  const heights = spread(rows.map((r) => r.reduce((a, v) => a + v, 0) / total), height, minRow);
  const out = [];
  let y = 0;
  rows.forEach((row, i) => {
    const sum = row.reduce((a, v) => a + v, 0) || 1;
    let x = 0;
    for (const w of spread(row.map((v) => v / sum), width, Math.min(minCol, width / row.length))) {
      out.push({ x, y, w, h: heights[i] });
      x += w;
    }
    y += heights[i];
  });
  return out;
}

// 依比例分配長度，但每份至少 min；超出的部分由夠大的那幾份按比例吸收
function spread(shares, size, min) {
  const fixed = new Set();
  for (;;) {
    const free = size - fixed.size * min;
    const sum = shares.reduce((a, s, i) => a + (fixed.has(i) ? 0 : s), 0) || 1;
    const next = shares.findIndex((s, i) => !fixed.has(i) && (s / sum) * free < min - 1e-9);
    if (next < 0 || fixed.size === shares.length - 1) return shares.map((s, i) => (fixed.has(i) ? min : (s / sum) * free));
    fixed.add(next);
  }
}

// 漲跌幅 → 色階。null（沒有可比的價格）與 0 都用中性色
export const shade = (pct, a = 0.7, b = 1.5) => {
  const v = Math.abs(pct ?? 0);
  if (!(v >= 0.005)) return "z";
  return (pct > 0 ? "u" : "d") + (v >= b ? 3 : v >= a ? 2 : 1);
};

/* ---------- 曲線 ---------- */

export function curvePoints(values, width, height, pad = 6) {
  if (!values.length) return [];
  const lo = Math.min(...values), hi = Math.max(...values), span = hi - lo;
  return values.map((v, i) => [
    values.length === 1 ? width : (i / (values.length - 1)) * width,
    span > 0 ? height - pad - ((v - lo) / span) * (height - pad * 2) : height / 2,
  ]);
}

export function smoothPath(pts) {
  if (!pts.length) return "";
  const f = (n) => n.toFixed(1);
  return "M" + pts[0].map(f).join(" ") + pts.slice(1).map((p, i) => {
    const q = pts[i], m = (q[0] + p[0]) / 2;
    return "C" + [m, q[1], m, p[1], p[0], p[1]].map(f).join(" ");
  }).join("");
}

// 單檔的相對走勢（起點 100）：用每天的漲跌幅串起來，分割那天當作沒動；中間缺的日子沿用前值
export function priceIndex(days, key) {
  let v = 100, started = false;
  const out = [];
  for (const d of days) {
    const g = d.items.get(key);
    if (!started) { if (!valid(g?.price)) continue; started = true; out.push(v); continue; }
    if (valid(g?.pct)) v *= 1 + g.pct / 100;
    out.push(v);
  }
  return out;
}

/* ---------- 損益 ---------- */

// 月曆：星期一開頭。台灣週六早上的快照帶著美股週五的漲跌，有資料的週末才多畫一欄
export function monthCells(days, year, month) {
  const prefix = `${year}-${String(month).padStart(2, "0")}-`;
  const byDate = new Map(days.filter((d) => d.date.startsWith(prefix)).map((d) => [Number(d.date.slice(8)), d]));
  const weekday = (n) => (new Date(Date.UTC(year, month - 1, n)).getUTCDay() + 6) % 7 + 1; // 一=1 … 日=7
  const columns = Math.max(5, ...[...byDate.keys()].map(weekday));
  const cells = [];
  for (let n = 1; n <= new Date(Date.UTC(year, month, 0)).getUTCDate(); n++) {
    const col = weekday(n);
    if (col <= columns) cells.push({ n, col, date: prefix + String(n).padStart(2, "0"), day: byDate.get(n) || null });
  }
  return { columns, cells };
}

// 有哪些月份可以看（新到舊），一定包含這個月
export function monthsWithDays(days, now = new Date()) {
  return [...new Set([taipeiDate(now).slice(0, 7), ...days.filter((d) => d.changeTwd !== null).map((d) => d.date.slice(0, 7))])].sort().reverse();
}

// 一年 12 個月的已實現（台幣）。換不成台幣的筆數另外回報，不當成零
export function realizedByMonth(lots, year, toTwd) {
  const months = Array(12).fill(0);
  let skipped = 0, count = 0;
  for (const l of lots) {
    if (!l.sellDate || l.sellDate.getFullYear() !== year) continue;
    const v = toTwd(l.pnl, l.currency);
    if (!valid(v)) { skipped++; continue; }
    months[l.sellDate.getMonth()] += v; count++;
  }
  return { months, total: months.reduce((a, v) => a + v, 0), skipped, count };
}

// 小格子放得下的千元寫法
export const thousands = (v) => {
  const k = Math.abs(v) / 1000, text = k >= 100 ? Math.round(k).toLocaleString("zh-TW") : k.toFixed(1);
  return (text === "0.0" ? "" : v > 0 ? "+" : "−") + text;
};
