// 嘉信網站「持股」頁匯出的 CSV（Accounts → Positions → Export）。
// 用途：券商端的股數與成本基準、美元現金、分拆後成本，拿來跟 App 用交易紀錄算出的持股比對。
// 檔案只在瀏覽器解析；存進 Firestore 的不含帳號號碼。
import { canonicalSymbol } from "./symbol-aliases.mjs";

const COLUMNS = {
  symbol: "Symbol", description: "Description", quantity: "Qty", price: "Price",
  marketValue: "Mkt Val", costBasis: "Cost Basis", assetType: "Asset Type",
};

function parseCsvLine(line) {
  const out = [];
  let cur = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

const num = (raw) => {
  const text = String(raw ?? "").trim();
  if (!text || text === "--" || text === "N/A") return null;
  const neg = /^-|^\(.*\)$/.test(text);
  const n = Number(text.replace(/[()$,%\s+-]/g, ""));
  if (!Number.isFinite(n)) throw new Error(`數值格式無效：${text}`);
  return neg ? -n : n;
};

// 美東時間（含夏令時間）轉 UTC：3 月第二個週日到 11 月第一個週日為 UTC-4，其餘 UTC-5。
function easternToUtc(y, m, d, hh, mm) {
  const nthSunday = (month, n) => {
    const first = new Date(Date.UTC(y, month - 1, 1)).getUTCDay();
    return 1 + ((7 - first) % 7) + (n - 1) * 7;
  };
  const dstStart = Date.UTC(y, 2, nthSunday(3, 2), 7); // 2:00 EST = 07:00 UTC
  const dstEnd = Date.UTC(y, 10, nthSunday(11, 1), 6); // 2:00 EDT = 06:00 UTC
  const asEst = Date.UTC(y, m - 1, d, hh + 5, mm);
  const offset = asEst - 3600000 >= dstStart && asEst - 3600000 < dstEnd ? 4 : 5;
  return new Date(Date.UTC(y, m - 1, d, hh + offset, mm));
}

function parseAsOf(title) {
  const m = /as of\s+(\d{1,2}):(\d{2})\s*(AM|PM)\s*ET,\s*(\d{4})\/(\d{1,2})\/(\d{1,2})/i.exec(title);
  if (!m) return null;
  let hh = Number(m[1]) % 12;
  if (m[3].toUpperCase() === "PM") hh += 12;
  const [y, mo, d] = [Number(m[4]), Number(m[5]), Number(m[6])];
  return { at: easternToUtc(y, mo, d, hh, Number(m[2])).toISOString(),
    date: `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
    time: `${String(hh).padStart(2, "0")}:${m[2]}` };
}

// 回傳 { asOf, asOfDate（美東日期）, asOfTime（美東 24 小時制）, accounts, holdings, options, cash, total }。
// 選「All Accounts」匯出時會有多個帳戶區段，同代號合併加總。
export function parseSchwabPositions(text) {
  const lines = String(text).replace(/^﻿/, "").split(/\r?\n/);
  const holdings = new Map();
  const options = [];
  let asOf = null, header = null, cash = 0, sawCash = false, total = null, accounts = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const cells = parseCsvLine(line);
    if (/^Positions for/i.test(cells[0])) {
      accounts++;
      const parsed = parseAsOf(cells[0]);
      if (!parsed) throw new Error("讀不到匯出時間（第一行的 as of …）");
      if (!asOf || parsed.at < asOf.at) asOf = parsed; // 多帳戶取最早的時間，保守
      header = null;
      continue;
    }
    if (cells[0] === "Symbol") {
      header = {};
      for (const [key, prefix] of Object.entries(COLUMNS)) {
        const i = cells.findIndex((c) => c === prefix || c.startsWith(prefix + " "));
        if (i >= 0) header[key] = i;
      }
      for (const key of ["symbol", "quantity", "marketValue", "costBasis"]) {
        if (header[key] === undefined) throw new Error(`找不到「${COLUMNS[key]}」欄位`);
      }
      continue;
    }
    if (!header) continue;
    const get = (key) => (header[key] === undefined ? "" : cells[header[key]] ?? "");
    const symbol = get("symbol");
    if (/^Cash & Cash Investments/i.test(symbol)) { cash += num(get("marketValue")) ?? 0; sawCash = true; continue; }
    if (/^(Positions|Account) Total/i.test(symbol)) { total = (total ?? 0) + (num(get("marketValue")) ?? 0); continue; }
    if (!symbol) continue;
    const row = {
      symbol, description: get("description"), quantity: num(get("quantity")), price: num(get("price")),
      marketValue: num(get("marketValue")), costBasis: num(get("costBasis")), assetType: get("assetType"),
    };
    if (/option/i.test(row.assetType) || /\d{2}\/\d{2}\/\d{4}/.test(symbol)) { options.push(row); continue; }
    if (row.quantity === null) throw new Error(`${symbol} 缺少股數`);
    const key = canonicalSymbol("US", symbol);
    const prev = holdings.get(key);
    if (prev) {
      prev.quantity += row.quantity;
      prev.marketValue = prev.marketValue === null || row.marketValue === null ? null : prev.marketValue + row.marketValue;
      prev.costBasis = prev.costBasis === null || row.costBasis === null ? null : prev.costBasis + row.costBasis;
    } else holdings.set(key, { ...row, symbol: key, brokerSymbol: symbol });
  }
  if (!asOf || !accounts) throw new Error("不是嘉信持股頁匯出的 CSV（第一行應為 Positions for account …）");
  if (!holdings.size && !sawCash) throw new Error("檔案裡沒有任何持股或現金");
  return { asOf: asOf.at, asOfDate: asOf.date, asOfTime: asOf.time, accounts, holdings: [...holdings.values()], options,
    cash: sawCash ? Math.round(cash * 100) / 100 : null, total };
}

// 與 App 的美股部位比對。appPositions：[{ symbol, shares, totalCost }]（已用 canonicalSymbol）。
// 回傳每檔的狀態：match（股數相同）、qty（股數不同）、missingInApp（嘉信有 App 沒有）、missingAtBroker（App 有嘉信沒有）。
export function compareSchwabPositions(broker, appPositions) {
  const app = new Map();
  for (const p of appPositions) {
    const key = canonicalSymbol("US", p.symbol);
    const a = app.get(key) || { shares: 0, cost: 0 };
    a.shares += p.shares || 0;
    a.cost += p.totalCost || 0;
    app.set(key, a);
  }
  const rows = [];
  for (const h of broker.holdings) {
    const a = app.get(h.symbol);
    app.delete(h.symbol);
    const appShares = a ? Math.round(a.shares * 1e6) / 1e6 : 0;
    const status = !a || appShares === 0 ? "missingInApp" : Math.abs(appShares - h.quantity) < 1e-4 ? "match" : "qty";
    rows.push({ symbol: h.symbol, brokerShares: h.quantity, appShares, brokerCost: h.costBasis,
      appCost: a ? Math.round(a.cost * 100) / 100 : null, status });
  }
  for (const [symbol, a] of app) {
    if (Math.abs(a.shares) < 1e-6) continue;
    rows.push({ symbol, brokerShares: 0, appShares: Math.round(a.shares * 1e6) / 1e6, brokerCost: null,
      appCost: Math.round(a.cost * 100) / 100, status: "missingAtBroker" });
  }
  const order = { qty: 0, missingInApp: 1, missingAtBroker: 2, match: 3 };
  return rows.sort((x, y) => order[x.status] - order[y.status] || x.symbol.localeCompare(y.symbol));
}
