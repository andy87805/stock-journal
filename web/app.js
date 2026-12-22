import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  signOut,
  onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  initializeFirestore,
  persistentLocalCache,
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  runTransaction,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { firebaseConfig, OWNER_UID } from "./firebase-config.js";
import { reconcile } from "./reconciliation.mjs";
import { archiveTrade, restoreTrade } from "./trash.mjs";
import { recordImport } from "./import-history.mjs";
import { journalBatch, undoJournalBatch } from "./import-undo.mjs";
import { buildPersonalBackup } from "./account-backup.mjs";
import { validateCashflow, cashflowTotals } from "./cashflows.mjs";
import { validateCashBalance, cashStatus, cashActivity, taipeiDay, CASH_CARRY_DAYS } from "./cash-balance.mjs";
import { validateOptionMark, optionValue } from "./option-marks.mjs";
import { performanceReport } from "./performance.mjs";
import { validateBaseline, compareBaseline } from "./broker-baseline.mjs";
import { exposureView } from "./exposure-view.mjs";
import { pnlView } from "./pnl-view.mjs";
import { isEtf, resolveSector } from "./sectors.mjs";
import { canonicalSymbol, symbolVariants } from "./symbol-aliases.mjs";
import { guessMarket, checkManualTrade } from "./trade-form.mjs";
import { schwabImportFreshness, blockingImports, SCHWAB_IMPORT_STALE_DAYS } from "./import-freshness.mjs";
import { SPINOFFS, confirmedSpinoffs, validateSpinoffConfirmation, spinoffAllocation, basisPctFromBroker } from "./corporate-actions.mjs";
import { parseSchwabPositions, compareSchwabPositions } from "./schwab-positions.mjs";
import { leveragedExposure, validateTargets, targetDeviations, dailyPriceChange, TARGET_GROUPS, TARGET_LABELS } from "./allocation.mjs";
import { holdingKey } from "./motion.mjs";
import { createMotion } from "./motion-ui.mjs";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = initializeFirestore(app, { localCache: persistentLocalCache() });

/* ---------- 資料位置 ---------- */

// 登入中的使用者。allowed 是「有沒有被開通」：註冊是開放的，能登入不等於能用。
const session = { uid: null, email: null, allowed: false, owner: false };

// 個人資料放在 users/{uid}/ 底下，兩個帳號彼此讀不到（規則見 firestore.rules）。
// 這兩個 helper 只能在登入後呼叫，session.uid 是空的時候路徑會是錯的，
// 所以刻意讓它直接壞掉而不是預設成某個人的資料。
function myCol(name) {
  if (!session.uid) throw new Error("尚未登入，不能存取個人資料");
  return collection(db, "users", session.uid, name);
}
function myDoc(name, id) {
  if (!session.uid) throw new Error("尚未登入，不能存取個人資料");
  return doc(db, "users", session.uid, name, id);
}

// 現價、代號名稱、匯率、除權息與財報日是市場資料不是個人資料，
// 開通的使用者共用同一份：省 API 額度，也不用為兩個人重複抓同一檔。
const sharedCol = (name) => collection(db, name);
const sharedDoc = (name, id) => doc(db, name, id);

const state = {
  cashflowsLoaded: false, snapshotsLoaded: false,
  optionMarks: {}, optionMarksError: "", baselines: [], baselinesError: "",
  brokerCash: null, cashBalance: null, targets: null, corporateActions: [], schwabPositions: null,
  cashflows: [],
  cashflowsError: "",
  snapshots: [],
  snapshotsError: "",
  trash: [],
  importRuns: [],
  importRunsError: "",
  trashError: "",
  positions: [],
  realized: [],
  lots: [],
  trades: [],
  dividends: [],
  options: [],
  symbols: {},
  personalSymbols: {},
  personalQuotes: {},
  settings: {},
  events: [],
  quotes: {},
  fx: {},
  syncMeta: [],
  allowlist: [],
  ready: false,
};

const DAY_MS = 86400000;

/* ---------- 代號圖示 ---------- */

// 沒有免費可靠的台股 logo 來源；向第三方抓圖等於把持股清單洩漏給那個服務，
// 而且離線就顯示不出來（本站是可離線使用的 PWA），所以圖示一律在本機依代號生成。
// 顯示名稱：介面上只有 2330 這種代號很難認，改成「台積電 2330」。
// 台股名稱由 sync/symbols_sync.py 從 TWSE 開放資料寫進 symbols；
// 美股名稱是嘉信匯出檔匯入時從 Description 一併寫入的。查不到就只顯示代號。
// Firestore 的 document ID 不能含斜線（會被當成路徑分隔，BRK/B 會變成三段而寫入失敗）。
// document ID 與 state 的索引鍵一律走這個函式，兩邊才不會一個寫得進去、一個查不到。
const symbolKey = (market, symbol) => `${market}:${String(symbol ?? "").replace(/\//g, "-")}`;

function symbolName(symbol, market = "TW") {
  // 同一檔的其他寫法（例：BRKB 與 BRK/B）只要有一個查得到名稱就用
  for (const variant of symbolVariants(market, symbol)) {
    const key = symbolKey(market, variant);
    const hit = state.personalSymbols[key] || state.symbols[key];
    if (hit && hit.name) return hit.name;
  }
  return "";
}

// 代號與名稱一起顯示。名稱在前、代號在後，跟券商 App 的習慣一致。
function symbolLabel(symbol, market = "TW") {
  const name = symbolName(symbol, market);
  return el("span", { class: "sym-label" }, [
    name ? el("span", { class: "sym-name", text: name }) : null,
    el("span", { class: "mono sym-code", text: String(symbol ?? "") }),
  ]);
}

/* ---------- utils ---------- */

const el = (tag, attrs = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "html") node.innerHTML = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c) node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
};

const parseDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
};

const fmtDate = (d) =>
  d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : "—";

const CURRENCY_SYMBOL = { TWD: "NT$", USD: "$" };

const fmtMoney = (n, currency = "TWD", digits = 0) => {
  if (n === null || n === undefined || isNaN(n)) return "—";
  const sym = CURRENCY_SYMBOL[currency] || "";
  const abs = Math.abs(n).toLocaleString("zh-TW", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return `${n < 0 ? "-" : ""}${sym}${abs}`;
};

const fmtNum = (n, digits = 2) =>
  n === null || n === undefined || isNaN(n)
    ? "—"
    : n.toLocaleString("zh-TW", { minimumFractionDigits: digits, maximumFractionDigits: digits });

// 股利再投資買進的是零碎股（嘉信匯出檔實測最小 0.0415 股），整數位數會顯示成「0 股」
const fmtShares = (n) =>
  n === null || n === undefined || isNaN(n) ? "—" : Number.isInteger(n) ? fmtNum(n, 0) : fmtNum(n, 4);

// 沒有匯率可用時的退路：各幣別各自一行，不併成一個數字。
// 全部金額都是 0（或整包是空的）時沒有幣別可推，由呼叫端指定要用哪一種幣別顯示這個 0。
const fmtMultiLines = (byCurrency, digits = 0, zeroCurrency = "TWD") => {
  const parts = Object.entries(byCurrency)
    .filter(([, v]) => Math.abs(v) > 0.0001)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .map(([c, v]) => fmtMoney(v, c, digits));
  return parts.length ? parts : [fmtMoney(0, zeroCurrency)];
};

const fmtMulti = (byCurrency, digits = 0) => fmtMultiLines(byCurrency, digits).join(" · ");

const pnlClass = (n) => (n > 0 ? "gain" : n < 0 ? "loss" : "muted");

const sumByCurrency = (items, valueFn) => {
  const out = {};
  for (const it of items) {
    const c = it.currency || "TWD";
    out[c] = (out[c] || 0) + valueFn(it);
  }
  return out;
};

const dominantCurrency = (obj) => {
  const keys = Object.keys(obj);
  if (!keys.length) return "TWD";
  return keys.sort((a, b) => Math.abs(obj[b]) - Math.abs(obj[a]))[0];
};

/* ---------- 匯率換算 ---------- */

// 匯率只讀 fx/USDTWD（同步腳本每日寫入）。讀不到就回 null，呼叫端必須退回分幣別顯示：
// 自己補一個「差不多」的匯率會做出看起來正常、實際是假的總額，比不換算更難發現錯誤。
const usdTwdRate = () => {
  const d = state.fx.USDTWD;
  return d && d.rate > 0 ? d.rate : null;
};

const toTwd = (amount, currency) => {
  if (amount === null || amount === undefined) return null;
  if (currency === "TWD") return amount;
  const rate = usdTwdRate();
  return currency === "USD" && rate ? amount * rate : null;
};

// 只要有一種幣別換不了就整包回 null，不做部分加總（少算一種幣別的總額比分開顯示更誤導）。
const sumTwd = (byCurrency) => {
  let total = 0;
  for (const [c, v] of Object.entries(byCurrency)) {
    const t = toTwd(v, c);
    if (t === null) return null;
    total += t;
  }
  return total;
};

const sectorOf = (symbol, market = "TW") => resolveSector(symbol,
  symbolVariants(market, symbol).map((v) => state.symbols[symbolKey(market, v)]?.sector).find(Boolean), symbolName(symbol, market));

const positionKey = (t) => `${t.market}:${t.symbol}`;

/* ---------- cost basis (移動平均法) ---------- */

// 買進滾動平均成本（手續費計入成本），賣出時以當下均價認列已實現損益。
// 持有天數的起算點在部位從 0 變正時重設，中途加碼不重算加權起始日。
function defaultCorporateActions() {
  return confirmedSpinoffs(state.corporateActions);
}

// actions：已確認的分拆（web/corporate-actions.mjs confirmedSpinoffs）。App 由 state 取得，
// 快照與同步腳本在 vm 裡提供 defaultCorporateActions。
function computeBook(trades, actions = defaultCorporateActions(), { quarantineSpinoff = true } = {}) {
  // 分拆：舊股成本依確認的比例分給新股，新股以分到的成本「買進」，不足一股的部分以零股現金「賣出」。
  // 用舊股在生效日前的部位（同一套記帳規則）算股數與平均成本。
  const extra = [];
  for (const a of actions) {
    const effective = new Date(a.effective + "T00:00:00Z");
    const before = trades.filter((t) => t.market === a.market && t.symbol === a.parent && t.tradeDate < effective);
    const pos = before.length ? computeBook(before, [], { quarantineSpinoff: false }).positions[0] : null;
    if (!pos || !(pos.shares > 0.000001)) continue;
    const childShares = pos.shares * a.ratio;
    const childCost = pos.shares * pos.avgCost * (1 - a.parentBasisPct / 100);
    const base = { market: a.market, currency: a.currency, broker: "schwab", tradeDate: effective, fee: 0, tax: 0, corporateAction: a.id };
    extra.push({ ...base, symbol: a.parent, side: "basis-adjust", factor: a.parentBasisPct / 100 });
    extra.push({ ...base, symbol: a.child, side: "buy", quantity: childShares, price: childCost / childShares });
    const fraction = childShares - Math.floor(childShares + 0.000000001);
    if (fraction > 0.000001 && a.cashInLieu !== null) {
      extra.push({ ...base, symbol: a.child, side: "sell", quantity: fraction, price: a.cashInLieu / fraction });
    }
  }
  if (extra.length) trades = [...trades, ...extra];

  const bySymbol = new Map();
  for (const t of trades) {
    const key = positionKey(t);
    if (!bySymbol.has(key)) bySymbol.set(key, []);
    bySymbol.get(key).push(t);
  }

  const positions = [];
  const lots = [];
  const issues = [];

  for (const [key, list] of bySymbol) {
    // Comcast 分拆於 2026-01-02 收盤後完成；目前 schema 尚無成本分攤。
    // 只隔離生效時仍持有的舊嘉信部位，不影響事前已賣光或事後才買入者。
    const spinoffDate = new Date("2026-01-03T00:00:00Z");
    if (quarantineSpinoff && key === "US:CMCSA" && Date.now() >= +spinoffDate &&
        !list.some(t => t.side === "basis-adjust") &&
        list.some(t => t.broker === "schwab" && t.tradeDate < spinoffDate)) {
      list.push({ side: "pending-spinoff", tradeDate: spinoffDate, broker: "schwab", currency: "USD" });
    }
    // 僅套用已核對事件；每次使用區域清單，不改原始成交。
    for (const split of verifiedStockSplits()) {
      const day = new Date(split.date + "T00:00:00Z");
      if (key === "US:" + split.symbol && list.every(t => t.broker === "schwab") &&
          !list.some(t => t.side === "split" && +t.tradeDate === +day) &&
          list.some(t => t.tradeDate < day)) {
        list.push({ side: "split", splitRatio: split.ratio, broker: "schwab", currency: "USD", tradeDate: day });
      }
    }
    // 生效日開盤前完成換股，必須早於同日買賣。
    const corporate = (t) => Number(t.side === "split" || t.side === "basis-adjust");
    list.sort((a, b) => a.tradeDate - b.tradeDate || corporate(b) - corporate(a));
    const lotStart = lots.length;
    let incomplete = false;
    let shares = 0;
    let avgCost = 0;
    let openedAt = null;
    const [market, symbol] = key.split(":");
    const currency = list[0].currency || (market === "TW" ? "TWD" : "USD");
    // 同一檔如果混了不同來源（手動補登＋嘉信匯入）就標成 manual，不謊稱是券商資料
    const brokers = new Set(list.map((t) => t.broker));
    const broker = brokers.size === 1 ? [...brokers][0] : "manual";

    for (const t of list) {
      if (t.side === "pending-spinoff") {
        if (shares > 0.000001) {
          issues.push({ symbol, market, message: "VSNT 分拆成本尚未分攤，請到「交易紀錄」頁上方的「核對 CMCSA → VSNT 分拆」填入成本比例與零股現金" });
          incomplete = true;
          break;
        }
        continue;
      }
      if (t.side === "basis-adjust") {
        avgCost *= t.factor;
        continue;
      }
      if (t.side === "split") {
        if (!Number.isFinite(t.splitRatio) || t.splitRatio <= 0 ||
            (t.splitRatio < 1 && Math.abs(shares * t.splitRatio - Math.round(shares * t.splitRatio)) > 0.000001)) {
          issues.push({ symbol, market, message: "換股比例或反分割零股待核對，需補齊現金替代交割紀錄" });
          incomplete = true;
          break;
        }
        shares *= t.splitRatio;
        avgCost /= t.splitRatio;
        continue;
      }
      const qty = Math.abs(t.quantity || 0);
      if (!qty) continue;
      if (t.side === "buy") {
        if (shares <= 0) openedAt = t.tradeDate;
        const totalCost = shares * avgCost + qty * t.price + (t.fee || 0);
        shares += qty;
        avgCost = shares > 0 ? totalCost / shares : 0;
      } else if (t.side === "sell") {
        if (qty > shares + 0.000001) {
          issues.push({ symbol, market, message: "賣出股數超過已知庫存，需核對期初庫存或公司行動" });
          incomplete = true;
          break;
        }
        const sold = qty;
        if (sold > 0) {
          const costBasis = sold * avgCost;
          const proceeds = sold * t.price - (t.fee || 0) - (t.tax || 0);
          lots.push({
            symbol,
            market,
            currency,
            broker,
            sellDate: t.tradeDate,
            quantity: sold,
            proceeds,
            costBasis,
            realizedPnL: proceeds - costBasis,
            holdingDays: openedAt ? Math.max(0, Math.round((t.tradeDate - openedAt) / DAY_MS)) : null,
          });
          shares -= sold;
          if (shares <= 0.000001) {
            shares = 0;
            avgCost = 0;
            openedAt = null;
          }
        }
      }
    }

    if (incomplete) {
      lots.splice(lotStart);
      continue;
    }
    if (shares > 0.000001) {
      positions.push({ symbol, market, currency, broker, shares, avgCost, openedAt });
    }
  }

  positions.sort((a, b) => b.shares * b.avgCost - a.shares * a.avgCost);
  lots.sort((a, b) => b.sellDate - a.sellDate);
  return { positions, lots, issues };
}

function verifiedStockSplits() {
  // 公告來源及支援範圍見 FIXES.md；舊 CUSIP 只用於當日成對換股核對。
  return [
    { symbol: "ANET", oldSymbol: "040413106", date: "2024-12-04", ratio: 4, action: "Stock Split", oldAction: "Stock Split Adj" },
    { symbol: "ETH", oldSymbol: "38964R104", date: "2024-11-20", ratio: 0.1, action: "Reverse Split", oldAction: "Reverse Split" },
  ];
}

function quoteFor(market, symbol) {
  const key = symbolKey(market, symbol);
  for (const q of [state.personalQuotes[key], state.quotes[key]]) {
    const updatedAt = q && parseDate(q.updatedAt);
    if (!q || !updatedAt) continue;
    const age = Date.now() - updatedAt.getTime();
    if (age < -300000 || age > 4 * DAY_MS) continue;
    if (Number.isFinite(Number(q.price)) && Number(q.price) > 0) return q;
  }
  return null;
}

const marketValue = (p) => {
  const q = quoteFor(p.market, p.symbol);
  return q && q.price ? p.shares * q.price : null;
};

/* ---------- 兩種來源合併 ---------- */

const SOURCE_LABEL = { sinopac: "永豐", schwab: "嘉信", manual: "手動" };
const COND_LABEL = { Cash: "現股", MarginTrading: "融資", ShortSelling: "融券" };

// 永豐給的是券商算好的結果，直接採用，不重算；手動交易則走移動平均法。
// marketValue / unrealizedPnl 為 null 代表「沒有現價所以算不出來」，和 0 是兩回事。
function allPositions() {
  const out = state.positions.map((p) => ({
    source: "sinopac",
    symbol: p.symbol,
    market: p.market,
    currency: p.currency,
    // 股數直接使用 Unit.Share 回傳；舊資料待下次同步補齊，不用均價反推。
    shares: p.shares,
    avgCost: p.avgPrice,
    totalCost: p.totalCost,
    lastPrice: p.lastPrice || null,
    marketValue: p.marketValue,
    unrealizedPnl: p.unrealizedPnl,
    exDividends: p.exDividends,
    earliestEntryDate: p.earliestEntryDate,
    cond: p.cond,
  }));

  for (const p of computeBook(state.trades).positions) {
    const mv = marketValue(p);
    const q = quoteFor(p.market, p.symbol);
    out.push({
      source: p.broker,
      symbol: p.symbol,
      market: p.market,
      currency: p.currency,
      shares: p.shares,
      avgCost: p.avgCost,
      totalCost: p.shares * p.avgCost,
      lastPrice: q && q.price ? q.price : null,
      marketValue: mv,
      unrealizedPnl: mv === null ? null : mv - p.shares * p.avgCost,
      exDividends: 0,
      earliestEntryDate: p.openedAt,
      cond: null,
    });
  }

  out.sort((a, b) => b.totalCost - a.totalCost);
  return out;
}

function allRealized() {
  const out = state.realized.map((r) => ({
    source: "sinopac",
    symbol: r.symbol,
    market: r.market,
    currency: r.currency,
    sellDate: r.sellDate,
    pnl: r.pnl,
    costBasis: r.entryCost,
    // 券商只給每股賣出價，沒有賣出總額，不硬湊
    proceeds: null,
    sellPrice: r.sellPrice,
    quantity: null,
    holdingDays: r.holdingDays,
    exDividendAmt: r.exDividendAmt,
  }));

  for (const l of computeBook(state.trades).lots) {
    out.push({
      source: l.broker,
      symbol: l.symbol,
      market: l.market,
      currency: l.currency,
      sellDate: l.sellDate,
      pnl: l.realizedPnL,
      costBasis: l.costBasis,
      proceeds: l.proceeds,
      sellPrice: null,
      quantity: l.quantity,
      holdingDays: l.holdingDays,
      exDividendAmt: 0,
    });
  }

  out.sort((a, b) => b.sellDate - a.sellDate);
  return out;
}

// 永豐沒有股利 API，配息只能拿到「累計金額」：庫存的 exDividends 與平倉的 exDividendAmt。
function brokerDividendTotals() {
  const bySymbol = new Map();
  const add = (r, amount, kind) => {
    if (!amount) return;
    const key = `${r.market}:${r.symbol}`;
    if (!bySymbol.has(key)) {
      bySymbol.set(key, {
        symbol: r.symbol,
        market: r.market,
        currency: r.currency,
        amount: 0,
        holding: 0,
        closed: 0,
      });
    }
    const s = bySymbol.get(key);
    s.amount += amount;
    s[kind] += amount;
  };
  for (const p of state.positions) add(p, p.exDividends, "holding");
  for (const r of state.realized) add(r, r.exDividendAmt, "closed");
  return [...bySymbol.values()].sort((a, b) => b.amount - a.amount);
}

// 交易紀錄頁的時間軸：買進來自 lots、永豐的賣出來自 realized、手動輸入的買賣來自 trades。
// realized 只有永豐的紀錄，手動賣出從 trades 進來，兩邊不會重複計入。
function allTransactions() {
  const out = [];

  for (const l of state.lots) {
    out.push({
      key: `lot:${l.id}`,
      side: "buy",
      source: "sinopac",
      symbol: l.symbol,
      market: l.market,
      currency: l.currency,
      date: l.tradeDate,
      amount: l.cost,
      lots: l.lots,
      unitPrice: l.unitPrice,
      fee: l.fee,
      status: l.status,
      pnl: null,
      shares: null,
      costBasis: null,
      holdingDays: null,
      trade: null,
    });
  }

  for (const r of state.realized) {
    out.push({
      key: `realized:${r.id}`,
      side: "sell",
      source: "sinopac",
      symbol: r.symbol,
      market: r.market,
      currency: r.currency,
      date: r.sellDate,
      amount: null,
      lots: r.lots,
      unitPrice: r.sellPrice,
      fee: r.fee + r.tax,
      status: null,
      pnl: r.pnl,
      shares: null,
      costBasis: r.entryCost,
      holdingDays: r.holdingDays,
      trade: null,
    });
  }

  for (const t of state.trades) {
    out.push({
      key: `trade:${t.id}`,
      side: t.side,
      source: t.broker,
      symbol: t.symbol,
      market: t.market,
      currency: t.currency,
      date: t.tradeDate,
      amount: t.quantity * t.price,
      lots: 0,
      unitPrice: t.price,
      fee: t.fee + t.tax,
      status: null,
      pnl: null,
      shares: t.quantity,
      costBasis: null,
      holdingDays: null,
      trade: t,
    });
  }

  out.sort((a, b) => b.date - a.date || a.symbol.localeCompare(b.symbol));
  return out;
}

/* ---------- firestore ---------- */

function normalizeTrade(id, d) {
  return {
    id,
    broker: d.broker || "manual",
    symbol: canonicalSymbol(d.market || "TW", d.symbol),
    market: d.market || "TW",
    side: d.side === "sell" ? "sell" : "buy",
    quantity: Number(d.quantity) || 0,
    price: Number(d.price) || 0,
    fee: Number(d.fee) || 0,
    tax: Number(d.tax) || 0,
    currency: d.currency || (d.market === "US" ? "USD" : "TWD"),
    tradeDate: parseDate(d.tradeDate) || new Date(0),
    note: d.note || "",
    externalId: d.externalId || "",
    syncedAt: d.syncedAt || null,
  };
}

// 市值一律是「股數 × 現價」，跟每日快照、券商庫存頁相同。同步寫入的 marketValue 是「成本＋損益」，
// 已先扣掉預估賣出的手續費與稅；拿它跟快照比，每天都會憑空少掉一點，看起來像下跌。
function brokerMarketValue(d) {
  const shares = Number(d.shares), price = Number(d.lastPrice);
  if (d.shares != null && shares >= 0 && price > 0) return shares * price;
  return d.marketValue == null ? null : Number(d.marketValue);
}

function normalizePosition(id, d) {
  return {
    id,
    broker: d.broker || "sinopac",
    symbol: String(d.symbol ?? ""),
    market: d.market || "TW",
    currency: d.currency || "TWD",
    avgPrice: Number(d.avgPrice) || 0,
    shares: d.shares == null || !Number.isFinite(Number(d.shares)) || Number(d.shares) < 0 ? null : Number(d.shares),
    lastPrice: Number(d.lastPrice) || 0,
    totalCost: d.totalCost == null ? null : Number(d.totalCost),
    marketValue: brokerMarketValue(d),
    unrealizedPnl: d.unrealizedPnl == null ? null : Number(d.unrealizedPnl),
    exDividends: Number(d.exDividends) || 0,
    earliestEntryDate: parseDate(d.earliestEntryDate),
    cond: d.cond || "Cash",
  };
}

function normalizeRealized(id, d) {
  return {
    id,
    broker: d.broker || "sinopac",
    symbol: String(d.symbol ?? ""),
    market: d.market || "TW",
    currency: d.currency || "TWD",
    sellDate: parseDate(d.sellDate) || new Date(0),
    lots: Number(d.lots) || 0,
    sellPrice: Number(d.sellPrice) || 0,
    pnl: Number(d.pnl) || 0,
    entryCost: Number(d.entryCost) || 0,
    fee: Number(d.fee) || 0,
    tax: Number(d.tax) || 0,
    exDividendAmt: Number(d.exDividendAmt) || 0,
    entryDate: parseDate(d.entryDate),
    // 券商算不出加權平均進場日時 entryDate / holdingDays 都會缺，不補估計值
    holdingDays:
      d.holdingDays === null || d.holdingDays === undefined || d.holdingDays === ""
        ? null
        : Number(d.holdingDays),
  };
}

function normalizeOption(id, d) {
  const expiry = String(d.expiry || "");
  const status = ["expired", "assigned", "closed"].includes(d.status) ? d.status : "open";
  return {
    id,
    broker: d.broker || "schwab",
    underlying: String(d.underlying ?? ""),
    market: d.market || "US",
    currency: d.currency || "USD",
    kind: d.kind === "C" ? "C" : "P",
    side: d.side === "long" ? "long" : "short",
    strike: Number(d.strike) || 0,
    expiry,
    contracts: Number(d.contracts) || 0,
    remainingContracts: Number(d.remainingContracts) || 0,
    events: Array.isArray(d.events) ? d.events : [],
    adjustment: d.adjustment || null,
    openDate: d.openDate || null,
    closeDate: d.closeDate || null,
    premium: Number(d.premium) || 0,
    fee: Number(d.fee) || 0,
    status,
    realizedPnl:
      d.realizedPnl === null || d.realizedPnl === undefined ? null : Number(d.realizedPnl),
    note: d.note || "",
    // 過了到期日卻沒有結算紀錄，多半是匯出區間沒涵蓋，不能當成還持有的部位
    staleOpen: status === "open" && expiry !== "" && expiry < new Date().toISOString().slice(0, 10),
  };
}

function normalizeLot(id, d) {
  return {
    id,
    broker: d.broker || "sinopac",
    symbol: String(d.symbol ?? ""),
    market: d.market || "TW",
    currency: d.currency || "TWD",
    status: d.status === "closed" ? "closed" : "open",
    tradeDate: parseDate(d.tradeDate),
    lots: Number(d.lots) || 0,
    cost: d.cost == null || !Number.isFinite(Number(d.cost)) ? null : Number(d.cost),
    // open 的庫存明細沒給單價，缺就是缺，不用 cost 回推
    unitPrice:
      d.unitPrice === null || d.unitPrice === undefined || d.unitPrice === ""
        ? null
        : Number(d.unitPrice),
    fee: Number(d.fee) || 0,
    exDividends: Number(d.exDividends) || 0,
    dseq: d.dseq || "",
  };
}

function normalizeFx(id, d) {
  return {
    id,
    base: d.base || "",
    quote: d.quote || "",
    rate: Number(d.rate) || 0,
    source: d.source || "",
    updatedAt: parseDate(d.updatedAt),
  };
}

// 換帳號時舊的監聽還掛在前一個人的路徑上，不取消掉會一直噴 permission-denied，
// 而且前一個人的資料會殘留在畫面上。登出時一律全部收掉並清空 state。
let unsubs = [];

function unsubscribeAll() {
  for (const stop of unsubs) {
    try {
      stop();
    } catch {
      /* 已經斷線的監聽再取消一次不影響 */
    }
  }
  unsubs = [];
  ledgerImportPanel = null;
  tradeDetail = null;
  loadFailedShown = false;
  Object.assign(state, {
    cashflowsLoaded: false, snapshotsLoaded: false,
    optionMarks: {}, optionMarksError: "", baselines: [], baselinesError: "",
    brokerCash: null, cashBalance: null, targets: null, corporateActions: [], schwabPositions: null,
    positions: [], realized: [], lots: [], trades: [], dividends: [], options: [],
    symbols: {}, personalSymbols: {}, personalQuotes: {}, settings: {}, events: [], quotes: {}, fx: {}, syncMeta: [],
    allowlist: [], trash: [], trashError: "", importRuns: [], importRunsError: "", snapshots: [], snapshotsError: "", cashflows: [], cashflowsError: "", ready: false,
  });
}

// 主要資料讀不到時要說出來，不然畫面會停在舊資料或空白，看起來像沒有持股
let loadFailedShown = false;
function loadFailed() {
  // 登出的瞬間監聽也會被拒絕，那是正常的
  if (!auth.currentUser || !session.uid || loadFailedShown) return;
  loadFailedShown = true;
  toast("部分資料讀取失敗", "畫面可能不是最新的，請完全關閉 App 再打開。", "danger");
}

function subscribe() {
  unsubs.push(onSnapshot(myDoc("brokerPositions", "schwab"), snap => {
    state.schwabPositions = snap.exists() ? snap.data() : null; scheduleRender();
  }, () => { state.schwabPositions = null; }));
  unsubs.push(onSnapshot(myDoc("brokerCash", "sinopac"), snap => {
    state.brokerCash = snap.exists() ? snap.data() : null; scheduleRender();
  }, () => { state.brokerCash = null; }));
  unsubs.push(onSnapshot(myCol("corporateActions"), snap => {
    state.corporateActions = snap.docs.map(d => ({ ...d.data(), id: d.id })); scheduleRender();
  }, () => { state.corporateActions = []; }));
  unsubs.push(onSnapshot(myDoc("settings", "targets"), snap => {
    state.targets = snap.exists() ? snap.data() : null; scheduleRender();
  }, () => { state.targets = null; }));
  unsubs.push(onSnapshot(myDoc("settings", "cashBalance"), snap => {
    state.cashBalance = snap.exists() ? snap.data() : null; scheduleRender();
  }, () => { state.cashBalance = null; }));
  unsubs.push(onSnapshot(myCol("optionMarks"), snap => {
    state.optionMarks = Object.fromEntries(snap.docs.map(d => [d.id, d.data()]));
    state.optionMarksError = ""; scheduleRender();
  }, () => { state.optionMarks = {}; state.optionMarksError = "選擇權估值讀取失敗。"; scheduleRender(); }));
  unsubs.push(onSnapshot(myCol("reconciliationBaselines"), snap => {
    state.baselines = snap.docs.map(d => ({ ...d.data(), id: d.id })).sort((a, b) => String(b.recordedAt).localeCompare(String(a.recordedAt)));
    state.baselinesError = ""; scheduleRender();
  }, () => { state.baselinesError = "對帳基準讀取失敗。"; scheduleRender(); }));
  unsubs.push(onSnapshot(myCol("cashflows"), snap => {
    state.cashflowsLoaded = true;
    state.cashflows = snap.docs.map(d => ({ ...d.data(), id: d.id })).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    state.cashflowsError = ""; scheduleRender();
  }, () => { state.cashflowsError = "入出金讀取失敗，請確認連線與權限。"; scheduleRender(); }));
  unsubs.push(onSnapshot(myCol("assetSnapshots"), snap => {
    state.snapshotsLoaded = true;
    state.snapshots = snap.docs.map(d => ({ ...d.data(), id: d.id })).sort((a, b) => String(a.date).localeCompare(String(b.date)));
    state.snapshotsError = ""; scheduleRender();
  }, () => { state.snapshotsError = "快照讀取失敗，請確認連線與權限。"; scheduleRender(); }));
  unsubs.push(onSnapshot(myCol("importRuns"), snap => {
    state.importRuns = snap.docs.map(d => ({ ...d.data(), id: d.id })).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    state.importRunsError = "";
    scheduleRender();
  }, () => { state.importRunsError = "匯入紀錄讀取失敗，請確認連線與權限。"; scheduleRender(); }));
  unsubs.push(onSnapshot(myCol("trash"), (snap) => {
    state.trash = snap.docs.map(d => ({ ...d.data(), id: d.id })).sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
    state.trashError = "";
    scheduleRender();
  }, () => { state.trashError = "垃圾桶讀取失敗，請確認連線與帳號權限。"; scheduleRender(); }));
  for (const [collectionName, field] of [["symbols", "personalSymbols"], ["quotes", "personalQuotes"]]) {
    unsubs.push(onSnapshot(myCol(collectionName), (snap) => {
      state[field] = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
      scheduleRender();
    }, loadFailed));
  }
  unsubs.push(onSnapshot(myCol("positions"), (snap) => {
    state.positions = snap.docs.map((d) => normalizePosition(d.id, d.data()));
    scheduleRender();
  }, loadFailed));

  unsubs.push(onSnapshot(myCol("realized"), (snap) => {
    state.realized = snap.docs.map((d) => normalizeRealized(d.id, d.data()));
    state.realized.sort((a, b) => b.sellDate - a.sellDate);
    scheduleRender();
  }, loadFailed));

  unsubs.push(onSnapshot(myCol("lots"), (snap) => {
    state.lots = snap.docs.map((d) => normalizeLot(d.id, d.data()));
    state.lots.sort((a, b) => b.tradeDate - a.tradeDate);
    scheduleRender();
  }, loadFailed));

  unsubs.push(onSnapshot(myDoc("settings", "import"), (snap) => {
    state.settings = snap.exists() ? snap.data() : {};
    scheduleRender();
  }, loadFailed));

  unsubs.push(onSnapshot(sharedCol("symbols"), (snap) => {
    const map = {};
    for (const d of snap.docs) {
      const v = d.data();
      map[d.id] = { symbol: v.symbol, market: v.market, name: v.name || "", sector: v.sector || "" };
    }
    state.symbols = map;
    scheduleRender();
  }, loadFailed));

  unsubs.push(onSnapshot(myCol("options"), (snap) => {
    state.options = snap.docs.map((d) => normalizeOption(d.id, d.data()));
    state.options.sort((a, b) => (b.openDate || "").localeCompare(a.openDate || ""));
    scheduleRender();
  }, loadFailed));

  unsubs.push(onSnapshot(myCol("trades"), (snap) => {
    state.trades = snap.docs.map((d) => normalizeTrade(d.id, d.data()));
    state.trades.sort((a, b) => b.tradeDate - a.tradeDate);
    scheduleRender();
  }, loadFailed));

  unsubs.push(onSnapshot(myCol("dividends"), (snap) => {
    state.dividends = snap.docs.map((d) => {
      const v = d.data();
      return {
        id: d.id,
        broker: v.broker || "",
        symbol: canonicalSymbol(v.market || "TW", v.symbol),
        market: v.market || "TW",
        currency: v.currency || (v.market === "US" ? "USD" : "TWD"),
        amount: Number(v.amount) || 0,
        shares: v.shares ? Number(v.shares) : null,
        payDate: parseDate(v.payDate) || new Date(0),
      };
    });
    state.dividends.sort((a, b) => b.payDate - a.payDate);
    scheduleRender();
  }, loadFailed));

  unsubs.push(onSnapshot(sharedCol("calendarEvents"), (snap) => {
    state.events = snap.docs.map((d) => {
      const v = d.data();
      return {
        id: d.id,
        symbol: eventSymbol(v),
        market: v.market || "TW",
        type: v.type || "exDividend",
        eventDate: parseDate(v.eventDate) || new Date(0),
        note: v.note || "",
      };
    });
    state.events.sort((a, b) => a.eventDate - b.eventDate);
    scheduleRender();
  }, loadFailed));

  unsubs.push(onSnapshot(sharedCol("quotes"), (snap) => {
    const q = {};
    for (const d of snap.docs) {
      const v = d.data();
      q[d.id] = { price: Number(v.price) || 0, source: v.source || "manual", updatedAt: parseDate(v.updatedAt) };
    }
    state.quotes = q;
    scheduleRender();
  }, loadFailed));

  unsubs.push(onSnapshot(sharedCol("fx"), (snap) => {
    const fx = {};
    for (const d of snap.docs) fx[d.id] = normalizeFx(d.id, d.data());
    state.fx = fx;
    scheduleRender();
  }, loadFailed));

  // 開通名單只有擁有者讀得到，其他人訂閱會被規則拒絕，所以不要無條件掛上去
  if (session.owner) {
    unsubs.push(onSnapshot(sharedCol("allowlist"), (snap) => {
      state.allowlist = snap.docs.map((d) => ({ email: d.id, ...d.data() }));
      scheduleRender();
    }, loadFailed));
  }

  unsubs.push(onSnapshot(myCol("syncMeta"), (snap) => {
    state.syncMeta = snap.docs.map((d) => ({
      id: d.id,
      lastSyncAt: parseDate(d.data().lastSyncAt),
      lastSuccess: d.data().lastSuccess !== false,
      lastStatus: d.data().lastStatus || (d.data().lastSuccess === false ? "failed" : "success"),
      lastError: d.data().lastError || "",
    }, loadFailed));
    renderSyncBadge();
    scheduleRender();
  }, loadFailed));
}

// 財報來源把 B 股寫成 BRK.B，交易紀錄是 BRK/B，要換成同一種寫法才對得上持股
const eventSymbol = (v) => canonicalSymbol(v.market || "TW", v.market === "US" ? String(v.symbol ?? "").replace(".", "/") : String(v.symbol ?? ""));

// 行事曆是所有使用者共用的一份，只列自己目前持有的，不然會看到別人持股的提醒
function upcomingEvents() {
  const held = new Set(allPositions().filter((p) => p.shares === null || p.shares > 0).map((p) => holdingKey(p.market, p.symbol)));
  return state.events.filter((e) => e.eventDate.getTime() >= Date.now() - DAY_MS && held.has(holdingKey(e.market, e.symbol)));
}

// 沒有網路時 Firestore 會先存在手機、連線後自動上傳，但寫入的 Promise 要等上傳完才結束。
// 不能讓畫面一直停在「儲存中」：等一下還沒好就當作已排隊，並說清楚不用再記一次。
async function settleOrQueue(write) {
  let timer;
  const late = new Promise((done) => { timer = setTimeout(() => done("queued"), navigator.onLine === false ? 300 : 8000); });
  const result = await Promise.race([write.then(() => "saved"), late]);
  clearTimeout(timer);
  if (result === "queued") {
    write.catch((err) => toast("剛才的資料沒有上傳成功", err.message, "danger"));
    toast("先存在這台裝置", "現在連不上網路，連上後會自動上傳，不用再記一次。", "info");
  }
  return result;
}

async function saveQuote(market, symbol, price) {
  await settleOrQueue(setDoc(
    myDoc("quotes", symbolKey(market, symbol)),
    { symbol, market, price, source: "manual", updatedAt: new Date().toISOString() },
    { merge: true }
  ));
}

async function saveTradeNote(id, note) {
  await settleOrQueue(updateDoc(myDoc("trades", id), { note }));
}

async function addManualTrade(data) {
  const id = `manual_${Date.now()}`;
  await settleOrQueue(setDoc(myDoc("trades", id), {
    ...data,
    broker: "manual",
    externalId: id,
    syncedAt: new Date().toISOString(),
  }));
}

async function deleteTrade(id) {
  return moveTradesToTrash([id]);
}

async function moveTradesToTrash(ids) {
  const uid = session.uid;
  const check = () => { if (!uid || session.uid !== uid) throw new Error("帳號已變更，已停止移至垃圾桶。"); };
  check();
  let done = 0;
  for (const id of [...new Set(ids)]) {
    check();
    const sourceRef = doc(db, "users", uid, "trades", id);
    const trashRef = doc(collection(db, "users", uid, "trash"));
    const deletedAt = new Date().toISOString();
    try {
      if (await runTransaction(db, tx => archiveTrade(tx, sourceRef, trashRef, deletedAt, check))) done++;
      check();
    } catch (err) {
      throw new Error("已確認移至垃圾桶 " + done + " 筆。本筆結果請重新載入核對；其餘尚未繼續。" + err.message);
    }
  }
  return done;
}

async function restoreFromTrash(id) {
  const uid = session.uid;
  const check = () => { if (!uid || session.uid !== uid) throw new Error("帳號已變更，已停止還原。"); };
  check();
  const result = await runTransaction(db, tx => restoreTrade(tx,
    doc(db, "users", uid, "trash", id), key => doc(db, "users", uid, "trades", key), check));
  check();
  return result;
}

/* ---------- 刪除交易紀錄 ---------- */

// 嘉信匯出檔是整段歷史，刪掉的紀錄下次匯入會原封不動長回來。
// 所以整檔刪除時把代號寫進忽略清單，匯入與抓現價都會跳過它，刪除才是持久的。
async function setIgnoredSymbols(symbols) {
  await setDoc(
    myDoc("settings", "import"),
    { ignoredSymbols: symbols, updatedAt: new Date().toISOString() },
    { merge: true }
  );
}

// 一筆交易可能同時對應多個 collection 的文件（買進批次、平倉、選擇權合約…），
// 這裡按代號把相關文件一起清掉，不然畫面上會留下半套資料。
function relatedDocRefs(symbols, market) {
  const set = new Set(symbols);
  const refs = [];
  for (const t of state.trades) {
    if (set.has(t.symbol) && t.market === market) refs.push(myDoc("trades", t.id));
  }
  for (const d of state.dividends) {
    if (set.has(d.symbol) && d.market === market) refs.push(myDoc("dividends", d.id));
  }
  for (const l of state.lots) {
    if (set.has(l.symbol) && l.market === market) refs.push(myDoc("lots", l.id));
  }
  for (const r of state.realized) {
    if (set.has(r.symbol) && r.market === market) refs.push(myDoc("realized", r.id));
  }
  for (const o of state.options) {
    if (set.has(o.underlying) && o.market === market) refs.push(myDoc("options", o.id));
  }
  for (const sym of set) {
    refs.push(myDoc("quotes", symbolKey(market, sym)));
    refs.push(myDoc("symbols", symbolKey(market, sym)));
  }
  return refs;
}

async function deleteDocsInBatches(refs, onProgress) {
  const expectedUid = session.uid;
  let done = 0;
  for (let i = 0; i < refs.length; i += BATCH_LIMIT) {
    if (!expectedUid || session.uid !== expectedUid) throw new Error("帳號已變更，已停止刪除；已確認刪除 " + done + " 筆，請回原帳號重新查閱。");
    const batch = writeBatch(db);
    for (const ref of refs.slice(i, i + BATCH_LIMIT)) batch.delete(ref);
    try {
      await batch.commit();
    } catch {
      throw new Error("刪除中斷：已確認刪除 " + done + " / " + refs.length + " 筆；本批結果未確認，請重新載入核對，不代表全部未刪除。");
    }
    done += Math.min(BATCH_LIMIT, refs.length - i);
    if (session.uid !== expectedUid) throw new Error("帳號已變更，已停止刪除；已確認刪除 " + done + " 筆，請回原帳號重新查閱。");
    if (onProgress) onProgress(done, refs.length);
  }
  return done;
}

/* ---------- 嘉信匯出檔解析 ---------- */

// Schwab 的 API 這個帳戶申請不到（開發者平台 2FA 只收美國門號），改用網站匯出的 JSON。
// 以下分類依實際匯出檔 1362 筆逐項確認，不是照文件猜的。
const SCHWAB_ACTIONS = {
  buy: new Set(["Buy", "Reinvest Shares"]), // Reinvest Shares 是股利再投入，有股數與價格，就是買進
  sell: new Set(["Sell"]),
  dividend: new Set([
    "Qualified Dividend", "Cash Dividend", "Non-Qualified Div", "Qual Div Reinvest",
    "Pr Yr Non Qual Div", "Short Term Cap Gain", "Bond Interest", "Credit Interest",
  ]),
  // 稅費用負數存進 dividends，加總時自然淨額，不用去跟個別股利配對（日期常對不起來）
  tax: new Set([
    "NRA Tax Adj", "ADR Mgmt Fee", "Foreign Tax Paid", "NRA Withholding",
    "Margin Interest", "Interest Adj", "Pr Yr NRA Tax",
  ]),
  optionOpen: new Set(["Sell to Open", "Buy to Open"]),
  optionClose: new Set(["Expired", "Assigned", "Buy to Close", "Sell to Close"]),
  // 現金搬移與公司行動，不是交易。Journaled Shares 名字誤導，實測沒有代號也沒有股數，
  // 內容是 TD Ameritrade 併入嘉信的現金搬移。Expired Rights 是認購權證到期不是選擇權。
  ignore: new Set([
    "Journaled Shares", "Internal Transfer", "Journal", "Wire Received",
    "Reverse Split", "Stock Split", "Stock Split Adj", "Cash In Lieu",
    "Dist Rights Trans", "Reinvestment Adj", "Expired Rights",
  ]),
};

const parseMoney = (v) => {
  if (v === null || v === undefined || v === "") return 0;
  let text = String(v).trim().replace(/[$\s]/g, "");
  if (/^\(.*\)$/.test(text)) text = "-" + text.slice(1, -1);
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(text)) throw new Error("數值格式無效");
  const n = Number(text.replace(/,/g, ""));
  if (!Number.isFinite(n)) throw new Error("數值格式無效");
  return n;
};

// 選擇權的日期是「07/20/2026 as of 07/17/2026」，as of 後面才是實際發生日
const parseSchwabDate = (v) => {
  const text = String(v || "");
  const part = text.includes(" as of ") ? text.split(" as of ")[1] : text;
  const m = part.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  const day = new Date(Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2])));
  if (day.getUTCFullYear() !== Number(m[3]) || day.getUTCMonth() + 1 !== Number(m[1]) || day.getUTCDate() !== Number(m[2])) return null;
  return `${m[3]}-${m[1]}-${m[2]}`;
};

const OPTION_SYMBOL_RE = /^(\S+)\s+(\d{2})\/(\d{2})\/(\d{4})\s+([\d.]+)\s+([CP])\b/;

// 實測有一筆 Assigned 的 Symbol 是空字串，合約寫在 Description（「5 TSLL1 12/19/2025 22.00 C」）
function parseOptionContract(row) {
  const fromSymbol = OPTION_SYMBOL_RE.exec(String(row.Symbol || "").trim());
  const desc = String(row.Description || "").trim().replace(/^\d+\s+/, "");
  const m = fromSymbol || OPTION_SYMBOL_RE.exec(desc);
  if (!m) return null;
  const expiry = parseSchwabDate(m[2] + "/" + m[3] + "/" + m[4]);
  const strike = Number(m[5]);
  if (!expiry || !Number.isFinite(strike) || strike <= 0) return null;
  return {
    underlying: m[1],
    expiry,
    strike,
    kind: m[6],
  };
}

const contractKey = (c) =>
  `schwab_${String(c.underlying).replace(/\//g, "-")}_${c.expiry}_${c.strike}_${c.kind}`;

// 同一筆再匯入一次要落在同一個 doc，不能變兩筆。用內容湊出穩定 id。
const stableId = (parts) =>
  parts.map((p) => String(p ?? "").replace(/[^\w.-]/g, "")).join("_");

const isTransactionNarrative = (desc) =>
  /TDA TRAN|@\s*[\d.]|^(BOUGHT|SOLD)/i.test(String(desc || ""));

const NAME_KEEP_UPPER = new Set(["ETF", "REIT", "ADR", "USA", "US", "II", "III", "IV", "AG", "SA", "NV", "PLC"]);

const titleCaseName = (raw) =>
  String(raw || "")
    .trim()
    .split(/\s+/)
    .map((w) =>
      NAME_KEEP_UPPER.has(w.toUpperCase())
        ? w.toUpperCase()
        : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
    )
    .join(" ");

function parseSchwabExport(json, ignoredSymbols = []) {
  if (!json || !Array.isArray(json.BrokerageTransactions)) throw new Error("這不是嘉信交易 JSON 匯出檔");
  const rows = json.BrokerageTransactions;
  // 忽略某檔時，它在匯出檔裡的其他寫法也一起跳過
  const ignoredSet = new Set(ignoredSymbols.flatMap((s) => symbolVariants("US", s)));
  const out = {
    trades: [], dividends: [], options: [], names: {}, skippedBySymbol: 0,
    ignored: 0, ignoredActions: {}, unclassified: [], spinoffCash: null,
    range: { from: json?.FromDate || "", to: json?.ToDate || "" },
    total: rows.length,
  };
  const contracts = new Map();
  const idCounts = new Map();
  const uniqueId = (base) => {
    const count = (idCounts.get(base) || 0) + 1;
    idCounts.set(base, count);
    return count === 1 ? base : base + "_occ" + count;
  };
  const optionRows = [];
  const nameTally = {};
  const verifiedRows = new Set();
  for (const split of verifiedStockSplits()) {
    const matching = rows.filter(r => r && parseSchwabDate(r.Date) === split.date &&
      ((r.Symbol === split.symbol && r.Action === split.action) ||
       (r.Symbol === split.oldSymbol && r.Action === split.oldAction)));
    // 缺其中一腿、多筆、金額非零或換股比例不符，一律留待核對。
    if (matching.length !== 2) continue;
    const incoming = matching.find(r => r.Symbol === split.symbol);
    const outgoing = matching.find(r => r.Symbol === split.oldSymbol);
    try {
      if (!incoming || !outgoing) continue;
      const before = -parseMoney(outgoing.Quantity);
      const after = parseMoney(incoming.Quantity);
      if (before <= 0 || after <= 0 || Math.abs(before * split.ratio - after) > 0.000001 ||
          matching.some(r => parseMoney(r.Amount) !== 0 || parseMoney(r["Fees & Comm"]) !== 0 || parseMoney(r.Price) !== 0)) continue;
      matching.forEach(r => verifiedRows.add(r));
    } catch { /* 無效值交由逐列驗證回報 */ }
  }

  // 「Reinvestment Adj」是嘉信沖銷一筆股利再投入（之後再重新入帳一次）。檔案裡兩筆 Reinvest Shares 都在，
  // 沖銷列若只忽略就會多算一次股數與成本，所以有對得上的再投入時改記成同價賣出。
  const reinvestKey = (r) => {
    try { return [String(r.Symbol || "").trim(), Math.abs(parseMoney(r.Quantity)), Math.abs(parseMoney(r.Amount))].join("|"); }
    catch { return null; }
  };
  const reinvestCounts = new Map();
  for (const r of rows) {
    if (r && String(r.Action || "").trim() === "Reinvest Shares") {
      const key = reinvestKey(r);
      if (key) reinvestCounts.set(key, (reinvestCounts.get(key) || 0) + 1);
    }
  }

  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      out.unclassified.push({ action: "", symbol: "", date: "", why: "交易列格式無效" });
      continue;
    }
    const action = String(row.Action || "").trim();
    const date = parseSchwabDate(row.Date);
    const symbol = String(row.Symbol || "").trim();
    let amount, fee, quantity, price;
    try {
      amount = parseMoney(row.Amount);
      fee = parseMoney(row["Fees & Comm"]);
      quantity = Math.abs(parseMoney(row.Quantity));
      price = parseMoney(row.Price);
    } catch {
      out.unclassified.push({ action, symbol, date: row.Date, why: "金額、股數、價格或費用格式無效" });
      continue;
    }

    // 使用者刪掉整檔後會列進忽略清單，不然每次匯入都會把刪掉的資料長回來
    // Nasdaq ECA2024-96：307359703 是 FFIE 舊 CUSIP；只擴充使用者已選擇的忽略範圍。
    if (symbol && (ignoredSet.has(symbol) || (symbol === "307359703" && ignoredSet.has("FFIE")))) {
      out.skippedBySymbol++;
      continue;
    }

    if (verifiedRows.has(row)) {
      out.ignored++;
      out.ignoredActions[action] = (out.ignoredActions[action] || 0) + 1;
      continue;
    }
    if (action === "Cash In Lieu" && symbol === "VSNT" && date === "2026-01-02" &&
        (state.corporateActions || []).some(a => a.id === "CMCSA-VSNT-2026-01-02" && a.confirmed === true)) {
      // 已在「核對分拆」確認：零股現金由分拆成本分攤處理，這列不另外寫入
      out.ignored++;
      out.ignoredActions[action] = (out.ignoredActions[action] || 0) + 1;
      continue;
    }
    if (action === "Cash In Lieu" && symbol === "VSNT" && date === "2026-01-02") {
      // 持股檔已算出成本比例、只差零股現金：這列就是那筆現金，匯入時一併完成分拆確認
      const pending = (state.corporateActions || []).find(a => a.id === "CMCSA-VSNT-2026-01-02" && a.confirmed !== true &&
        Number(a.parentBasisPct) > 0 && Number(a.parentBasisPct) < 100);
      if (pending && amount >= 0 && !out.spinoffCash) {
        out.spinoffCash = { id: pending.id, parentBasisPct: Number(pending.parentBasisPct), amount: Math.round(amount * 100) / 100 };
        out.ignored++;
        out.ignoredActions[action] = (out.ignoredActions[action] || 0) + 1;
        continue;
      }
      out.unclassified.push({ action, symbol, date: row.Date,
        why: "收到 USD " + amount.toFixed(2) + "，是 VSNT 不足一股的零股現金，不是股息或全額獲利。先在這裡匯入嘉信「持股」頁的 CSV，再重新匯入這份 JSON 就會自動處理；也可以到上方「核對 CMCSA → VSNT 分拆」手動填成本比例與這個金額。" });
      continue;
    }
    if (["Reverse Split", "Stock Split", "Stock Split Adj", "Cash In Lieu"].includes(action)) {
      out.unclassified.push({ action, symbol, date: row.Date, why: "公司行動需要先核對換股比例與成本，暫停匯入以避免錯算" });
      continue;
    }
    if (action === "Reinvestment Adj" && symbol && date && quantity > 0 && amount > 0 &&
        (reinvestCounts.get(reinvestKey(row)) || 0) >= 2) {
      // 原本那筆和重新入帳那筆都還在，扣掉一筆才不會重複
      reinvestCounts.set(reinvestKey(row), reinvestCounts.get(reinvestKey(row)) - 1);
      out.trades.push({
        broker: "schwab", symbol, market: "US", currency: "USD", side: "sell",
        quantity, price: amount / quantity, fee: 0, tax: 0,
        tradeDate: `${date}T00:00:00Z`,
        externalId: uniqueId(stableId([date, symbol, "ADJ", quantity, amount])),
        action,
      });
      continue;
    }
    if (SCHWAB_ACTIONS.ignore.has(action)) {
      out.ignored++;
      out.ignoredActions[action] = (out.ignoredActions[action] || 0) + 1;
      continue;
    }

    if (SCHWAB_ACTIONS.optionOpen.has(action) || SCHWAB_ACTIONS.optionClose.has(action)) {
      const c = parseOptionContract(row);
      if (c && (ignoredSet.has(c.underlying) || (c.underlying === "TSLL1" && ignoredSet.has("TSLL")))) { out.skippedBySymbol++; continue; }
      if (!c || !date) {
        out.unclassified.push({ action, symbol, date: row.Date, why: "選擇權合約代號無法解析" });
        continue;
      }
      optionRows.push({ contract: c, action, date, row, amount, fee });
      continue;
    }

    const isBuy = SCHWAB_ACTIONS.buy.has(action);
    const isSell = SCHWAB_ACTIONS.sell.has(action);
    if (isBuy || isSell) {
      if (!symbol || !date || !quantity || price <= 0) {
        out.unclassified.push({ action, symbol, date: row.Date, why: "缺少代號、日期或股數" });
        continue;
      }
      if (row.Description) {
        const tally = (nameTally[symbol] = nameTally[symbol] || {});
        tally[row.Description] = (tally[row.Description] || 0) + 1;
      }
      const externalId = uniqueId(stableId([date, symbol, isBuy ? "B" : "S", quantity, price, amount]));
      // 債券／定存單的價格是「每 100 元面額」報價（例：1,000 面額 @ 100.00 = 1,000 元）。
      // 股數 × 價格剛好是金額的 100 倍時換算成每 1 元面額；編號仍用原始價格，重新匯入會覆蓋舊的那筆。
      const gross = Math.abs(amount) - (isBuy ? -1 : 1) * Math.abs(fee);
      const perPar = Math.abs(amount) > 0 && Math.abs(quantity * price / 100 - gross) < 0.02 &&
        Math.abs(quantity * price - gross) > 1;
      out.trades.push({
        broker: "schwab", symbol, market: "US", currency: "USD",
        side: isBuy ? "buy" : "sell",
        quantity, price: perPar ? price / 100 : price, fee, tax: 0,
        ...(perPar ? { priceBasis: "per-1-par" } : {}),
        tradeDate: `${date}T00:00:00Z`,
        externalId,
        action,
      });
      continue;
    }

    const isDiv = SCHWAB_ACTIONS.dividend.has(action);
    const isTax = SCHWAB_ACTIONS.tax.has(action);
    if (isDiv || isTax) {
      if (!date) {
        out.unclassified.push({ action, symbol, date: row.Date, why: "日期無法解析" });
        continue;
      }
      out.dividends.push({
        broker: "schwab", symbol: symbol || "(現金)", market: "US", currency: "USD",
        amount, // 稅費本來就是負數，加總自然淨額
        kind: isTax ? "tax" : action === "Credit Interest" || action === "Bond Interest" ? "interest" : "dividend",
        payDate: `${date}T00:00:00Z`,
        externalId: uniqueId(stableId([date, symbol || "CASH", action, amount])),
        action,
      });
      continue;
    }

    out.unclassified.push({ action, symbol, date: row.Date, why: "未知的交易類型" });
  }

  // OCC #57857：只支援已核對的 TSLL → TSLL1，2025-12-10 生效。
  // 指派的現金腿與口數腿必須唯一配對；保留原始兩列供追溯，不重複平倉。
  const cashLegs = optionRows.filter(e => e.contract.underlying === "TSLL1" &&
    e.action === "Assigned" && !String(e.row.Symbol || "").trim() && !parseMoney(e.row.Quantity));
  const consumedCash = new Set();
  for (const e of optionRows) {
    if (e.contract.underlying !== "TSLL1" || e.action !== "Assigned" || !parseMoney(e.row.Quantity)) continue;
    const matches = cashLegs.filter(c => c.date === e.date && contractKey(c.contract) === contractKey(e.contract));
    const closingCount = optionRows.filter(c => c.action === "Assigned" && c.date === e.date &&
      contractKey(c.contract) === contractKey(e.contract) && parseMoney(c.row.Quantity)).length;
    const cash = matches[0];
    const descriptionQty = cash && /^(\d+)\s+TSLL1\s/.exec(String(cash.row.Description || ""));
    const qty = Math.abs(parseMoney(e.row.Quantity));
    if (matches.length !== 1 || closingCount !== 1 || !descriptionQty || Number(descriptionQty[1]) !== qty ||
        Math.abs(Math.abs(cash.amount) - qty * 57.94) > 0.000001 || cash.fee !== 0 || e.amount !== 0) continue;
    e.amount = cash.amount;
    e.row = { ...e.row, Amount: String(cash.amount), SourceEvents: [e.row, cash.row] };
    consumedCash.add(cash);
  }

  // 依日期逐筆計算。不同開倉、部分平倉均保留現金流。
  optionRows.sort((a, b) => a.date.localeCompare(b.date) ||
    Number(!SCHWAB_ACTIONS.optionOpen.has(a.action)) - Number(!SCHWAB_ACTIONS.optionOpen.has(b.action)));
  for (const entry of optionRows) {
    if (consumedCash.has(entry)) continue;
    const { contract, action, date, row, amount, fee } = entry;
    const adjusted = contract.underlying === "TSLL1";
    const key = contractKey(adjusted ? { ...contract, underlying: "TSLL" } : contract);
    const opening = SCHWAB_ACTIONS.optionOpen.has(action);
    if (adjusted && (opening || date < "2025-12-10" || date > "2025-12-19" || contract.expiry !== "2025-12-19" ||
        !contracts.has(key) || contracts.get(key).events.some(r => parseSchwabDate(r.Date) >= "2025-12-10" && SCHWAB_ACTIONS.optionOpen.has(r.Action)))) {
      out.unclassified.push({ action, symbol: row.Symbol, date, why: "調整合約缺少生效日前的對應開倉，暫不合併" });
      continue;
    }
    const quantity = Math.abs(parseMoney(row.Quantity));
    if (!quantity) {
      out.unclassified.push({ action, symbol: row.Symbol, date, why: "選擇權口數缺漏或為零" });
      continue;
    }
    const c = contracts.get(key) || {
      ...contract, id: key, broker: "schwab", market: "US", currency: "USD",
      side: action === "Sell to Open" || action === "Buy to Close" ? "short" : "long",
      contracts: 0, totalContracts: 0, premium: 0, fee: 0, status: "open",
      openDate: null, closeDate: null, realizedPnl: 0, openPremium: 0, events: [],
    };
    if (!adjusted && c.adjustment) {
      out.unclassified.push({ action, symbol: row.Symbol, date, why: "標準與調整合約同時存在，需分開核對" });
      continue;
    }
    if (opening) {
      const side = action === "Sell to Open" ? "short" : "long";
      if (c.contracts && c.side !== side) {
        out.unclassified.push({ action, symbol: row.Symbol, date, why: "同合約同時有多空部位，需分帳核對" });
        continue;
      }
      c.side = side;
      c.contracts += quantity;
      c.totalContracts += quantity;
      c.openPremium += amount;
      c.premium += amount;
      c.openDate = c.openDate || date;
      c.status = "open";
      c.closeDate = null;
    } else {
      if (adjusted && action === "Assigned" &&
          Math.abs(amount - (c.side === "short" ? -1 : 1) * (contract.kind === "C" ? 1 : -1) * quantity * 57.94) > 0.000001) {
        out.unclassified.push({ action, symbol: row.Symbol, date, why: "TSLL1 指派現金交割缺漏或金額不符" });
        continue;
      }
      if (quantity > c.contracts || !c.openDate ||
          (action === "Buy to Close" && c.side !== "short") ||
          (action === "Sell to Close" && c.side !== "long")) {
        out.unclassified.push({ action, symbol: row.Symbol, date, why: "缺少對應開倉或合約調整資料，請匯出完整期間" });
        continue;
      }
      const allocated = c.openPremium * quantity / c.contracts;
      c.realizedPnl += allocated + amount;
      c.openPremium -= allocated;
      c.contracts -= quantity;
      c.status = c.contracts ? "open" : action === "Assigned" ? "assigned" : action === "Expired" ? "expired" : "closed";
      c.closeDate = c.contracts ? null : date;
    }
    if (adjusted) c.adjustment = { symbol: "TSLL1", effectiveDate: "2025-12-10", sharesPerContract: 100, cashPerContract: 57.94, source: "OCC 57857" };
    c.fee += fee;
    c.events.push(row);
    contracts.set(key, c);
  }
  for (const c of contracts.values()) {
    c.staleOpen = c.status === "open" && c.expiry < new Date().toISOString().slice(0, 10);
    if (c.status === "open" && !c.events.some(r => SCHWAB_ACTIONS.optionClose.has(r.Action))) c.realizedPnl = null;
    c.remainingContracts = c.contracts;
    if (!c.contracts) c.contracts = c.totalContracts;
    out.options.push(c);
  }
  // Description 有時是搬帳的交易敘述（「TDA TRAN - Bought 1 (BRK B) @311.82」）而不是公司名。
  // 排掉那些之後取出現次數最多的；全部都是敘述就不給名稱，介面退回只顯示代號。
  for (const [symbol, tally] of Object.entries(nameTally)) {
    const best = Object.entries(tally)
      .filter(([desc]) => !isTransactionNarrative(desc))
      .sort((a, b) => b[1] - a[1])[0];
    if (best) out.names[symbol] = titleCaseName(best[0]);
  }

  out.options.sort((a, b) => String(b.openDate || "").localeCompare(String(a.openDate || "")));
  return out;
}

// Firestore 單批上限 500 筆，這份匯出檔會產生上千份文件
const BATCH_LIMIT = 450;

async function commitInBatches(writes, onProgress) {
  const expectedUid = session.uid;
  let done = 0;
  for (let i = 0; i < writes.length; i += BATCH_LIMIT) {
    if (!expectedUid || session.uid !== expectedUid) throw new Error("帳號已變更，已停止匯入；請用原帳號重試原檔。");
    const batch = writeBatch(db);
    for (const w of writes.slice(i, i + BATCH_LIMIT)) batch.set(w.ref, w.data, { merge: true });
    try {
      await batch.commit();
    } catch {
      throw new Error("匯入中斷：已確認寫入 " + done + " / " + writes.length + " 筆；本批結果未確認，並未自動回復。請以原帳號、同一份原檔重試，不要先刪除既有資料。");
    }
    done += Math.min(BATCH_LIMIT, writes.length - i);
    if (session.uid !== expectedUid) throw new Error("帳號已變更，已停止匯入；已確認寫入 " + done + " 筆，請回原帳號核對。");
    if (onProgress) await onProgress(done, writes.length);
  }
  return done;
}

async function withImportLock(task) {
  const uid = session.uid;
  if (!uid) throw new Error("尚未登入，不能匯入");
  if (typeof navigator === "undefined" || !navigator.locks?.request) {
    throw new Error("此瀏覽器不支援安全匯入鎖，請改用最新版 Safari、Chrome 或 Edge。");
  }
  // Web Locks 同源、同瀏覽器分頁共用，頁面關閉自動釋放；不宣稱跨裝置互斥。
  return navigator.locks.request("stock-journal:import:" + uid, { mode: "exclusive", ifAvailable: true }, async lock => {
    if (!lock) throw new Error("另一個分頁正在匯入，請等該次完成後再試。");
    if (session.uid !== uid) throw new Error("帳號已變更，已停止匯入");
    return task();
  });
}

async function importSchwab(parsed, onProgress, onAudit, writer = commitInBatches) {
  const expectedUid = session.uid;
  const checkSession = () => {
    if (!expectedUid || session.uid !== expectedUid) throw new Error("帳號已變更，已停止匯入");
  };
  checkSession();
  if (parsed.unclassified.length) throw new Error("有未能可靠解析的紀錄，請先核對後再匯入。");
  const syncedAt = new Date().toISOString();
  const writes = [];
  // 與既有紀錄對不上的合約：保留原本那份、不覆寫，其餘照常匯入，完成後列出來
  const kept = new Map();
  parsed.keptOptions = [];
  for (const option of parsed.options) {
    if (option.adjustment) {
      const adjustedId = contractKey({ ...option, underlying: option.adjustment.symbol });
      const duplicate = await getDoc(myDoc("options", adjustedId));
      checkSession();
      if (duplicate.exists()) throw new Error("已有分開儲存的調整合約，請先備份對帳，避免重複計算。");
    }
    const existing = await getDoc(myDoc("options", option.id));
    checkSession();
    if (!existing.exists()) continue;
    const prior = existing.data();
    const from = parseSchwabDate(parsed.range.from), to = parseSchwabDate(parsed.range.to);
    if (!from || !to || (prior.openDate && prior.openDate < from) ||
        (prior.closeDate && prior.closeDate > to)) {
      throw new Error("選擇權匯出期間未涵蓋既有合約，請重新匯出完整歷史。");
    }
    // 宣告的日期範圍不能證明資料完整：逐筆（含重複次數）保留既有事件。
    // TSLL1 合併現金腿保有 SourceEvents，核對時展開回原始兩筆。
    const eventCounts = (events) => {
      if (!Array.isArray(events) || !events.length) return null;
      const counts = new Map();
      for (const event of events) {
        const originals = Array.isArray(event?.SourceEvents) ? event.SourceEvents : [event];
        if (!originals.length) return null;
        for (const row of originals) {
          if (!row || typeof row !== "object") return null;
          // 比對內容而不是字串格式：嘉信不同時期匯出的「$1,186.50」「1186.5」、日期寫法可能不同
          const text = (field) => String(row[field] ?? "").trim();
          const num = (field) => {
            const t = text(field).replace(/[$,\s]/g, "");
            return t !== "" && Number.isFinite(Number(t)) ? Number(t) : t;
          };
          const key = JSON.stringify([parseSchwabDate(text("Date")) || text("Date"), text("Action"), text("Symbol"),
            num("Quantity"), num("Price"), num("Amount"), num("Fees & Comm"),
            text("Symbol") ? "" : text("Description")]);
          counts.set(key, (counts.get(key) || 0) + 1);
        }
      }
      return counts;
    };
    const oldEvents = eventCounts(prior.events), newEvents = eventCounts(option.events);
    const missing = !oldEvents || !newEvents ? null : [...oldEvents].find(([key, count]) => (newEvents.get(key) || 0) < count);
    if (!oldEvents || !newEvents || missing) {
      let detail = "";
      try { const [date, action] = JSON.parse(missing[0]); detail = `${date} ${action}`; } catch { /* 沒有可顯示的事件 */ }
      kept.set(option.id, { id: option.id, underlying: option.underlying || "", missing: detail });
    }
  }
  parsed.keptOptions = [...kept.values()];

  for (const t of parsed.trades) {
    const { action, ...data } = t;
    // note 是使用者自己寫的，重新匯入不可覆寫，所以不放進 payload
    writes.push({ ref: myDoc("trades", `schwab_${t.externalId}`), data: { ...data, syncedAt } });
  }
  for (const d of parsed.dividends) {
    const { action, ...data } = d;
    writes.push({ ref: myDoc("dividends", `schwab_${d.externalId}`), data: { ...data, syncedAt } });
  }
  for (const o of parsed.options) {
    if (kept.has(o.id)) continue;
    const { id, staleOpen, ...data } = o;
    writes.push({ ref: myDoc("options", id), data: { ...data, syncedAt } });
  }
  // 匯出檔的 Description 就是公司名稱，順便存起來讓介面顯示「Tesla Inc TSLA」
  for (const [symbol, name] of Object.entries(parsed.names)) {
    writes.push({
      ref: myDoc("symbols", symbolKey("US", symbol)),
      data: { symbol, market: "US", name, source: "schwab", updatedAt: syncedAt },
    });
  }

  // 所有衝突檢查完成前不寫入任何批次，避免相同 ID 靜默覆蓋不同成交。
  const identity = (data) => JSON.stringify([
    data.broker, data.market, data.symbol, data.side || "", data.currency,
    data.quantity ?? null, data.price ?? null, data.amount ?? null,
    data.tradeDate || data.payDate || "", data.fee || 0, data.tax || 0,
  ]);
  const records = writes.filter(item => "externalId" in item.data);
  let existingRecords = 0;
  // 內容完全相同的既有紀錄不重寫（寫入是合併，只比這次要寫的欄位；syncedAt 除外）
  const unchanged = new Set();
  const canon = (v) => JSON.stringify(v ?? null, (k, x) => x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x);
  const sameAsStored = (old, next) => Object.entries(next).every(([k, v]) => k === "syncedAt" || canon(old[k]) === canon(v));
  for (let i = 0; i < records.length; i += 20) {
    checkSession();
    const group = records.slice(i, i + 20);
    const existingDocs = await Promise.all(group.map(item => getDoc(item.ref)));
    checkSession();
    for (let j = 0; j < group.length; j++) {
      const existing = existingDocs[j];
      if (existing.exists()) existingRecords++;
      // 舊版把債券／定存單存成每 100 元面額的價格；同一筆換算成每 1 元面額屬於更正，可以覆蓋
      const next = group[j].data;
      const corrected = (old) => next.priceBasis === "per-1-par" && Number.isFinite(old.price) &&
        identity({ ...old, price: old.price / 100 }) === identity(next);
      if (existing.exists() && identity(existing.data()) !== identity(next) && !corrected(existing.data())) {
        const when = String(next.tradeDate || next.payDate || "").slice(0, 10);
        throw new Error(`匯入紀錄與既有成交 ID 衝突（${next.symbol || "現金"} ${when}），尚未寫入；請先核對原始匯出檔。`);
      }
      if (existing.exists() && sameAsStored(existing.data(), next)) unchanged.add(group[j]);
    }
  }
  checkSession();
  if (onAudit) await onAudit({ existingRecords, newRecords: records.length - existingRecords,
    optionDocuments: parsed.options.length - kept.size, keptOptions: kept.size, nameDocuments: Object.keys(parsed.names).length });
  checkSession();
  const toWrite = writes.filter((w) => !unchanged.has(w));
  await writer(toWrite, onProgress);
  return toWrite.length;
}

async function writeJournaledImport(runRef, uid, writes, onProgress) {
  const check = () => { if (!uid || session.uid !== uid) throw new Error("帳號已變更，已停止匯入。"); };
  for (let i = 0; i < writes.length; i += 25) {
    check();
    const entries = writes.slice(i, i + 25).map((w, n) => ({ ...w,
      collection: w.ref.parent.id, journalRef: doc(runRef, "changes", String(i + n).padStart(8, "0")),
    }));
    await runTransaction(db, tx => journalBatch(tx, runRef, entries, check));
    check();
    if (onProgress) await onProgress(Math.min(i + 25, writes.length), writes.length);
  }
  return writes.length;
}

async function undoImport(id) {
  return withImportLock(async () => {
    const uid = session.uid;
    const check = () => { if (!uid || session.uid !== uid) throw new Error("帳號已變更，已停止撤銷。"); };
    const ref = doc(db, "users", uid, "importRuns", id);
    check();
    await runTransaction(db, async tx => {
      const snap = await tx.get(ref);
      check();
      if (!snap.exists() || snap.data().journalVersion !== 1 ||
          !["completed", "interrupted", "undo_partial"].includes(snap.data().status)) {
        throw new Error("這次匯入尚不能撤銷，或其他裝置正在操作。");
      }
      tx.update(ref, { status: "undoing", undoError: "" });
    });
    try {
      const snap = await getDocs(collection(ref, "changes"));
      check();
      const entries = snap.docs.sort((a, b) => b.id.localeCompare(a.id)).map(d => {
        const j = d.data();
        if (!["trades", "dividends", "options", "symbols"].includes(j.collection) ||
            typeof j.sourceId !== "string" || !j.sourceId || j.sourceId.includes("/")) throw new Error("撤銷紀錄格式異常。");
        return { collection: j.collection, journalRef: d.ref, ref: doc(db, "users", uid, j.collection, j.sourceId) };
      });
      for (let i = 0; i < entries.length; i += 25) {
        check();
        await runTransaction(db, tx => undoJournalBatch(tx, ref, entries.slice(i, i + 25), check));
      }
      check();
      await updateDoc(ref, { status: "undone", undoneAt: new Date().toISOString() });
    } catch (err) {
      if (session.uid === uid) {
        try { await updateDoc(ref, { status: "undo_partial", undoError: String(err.message || "撤銷失敗").slice(0, 500) }); } catch { /* remain visibly pending */ }
      }
      throw new Error("撤銷未全部完成，已完成部分保留，可核對後重試。" + err.message);
    }
  });
}

/* ---------- charts ---------- */

// 軸標籤空間有限，用 K/M 縮寫，不然長金額會被裁掉
const fmtAxis = (n, currency) => {
  const sym = CURRENCY_SYMBOL[currency] || "";
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1e6) return `${sign}${sym}${(abs / 1e6).toFixed(abs >= 1e7 ? 0 : 1)}M`;
  if (abs >= 1e3) return `${sign}${sym}${(abs / 1e3).toFixed(0)}K`;
  return `${sign}${sym}${Math.round(abs)}`;
};

function lineChart(points, currency) {
  const W = 640;
  const H = 220;
  const padL = 52;
  const padR = 20;
  const padT = 12;
  const padB = 28;

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("class", "chart");
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");

  const ns = (tag, attrs) => {
    const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    return n;
  };

  if (points.length < 2) {
    const t = ns("text", { x: W / 2, y: H / 2, "text-anchor": "middle", class: "axis-text" });
    t.textContent = "資料點不足，無法繪圖";
    svg.appendChild(t);
    return svg;
  }

  const values = points.map((p) => p.value);
  let min = Math.min(0, ...values);
  let max = Math.max(0, ...values);
  if (min === max) {
    max = min + 1;
  }
  const pad = (max - min) * 0.1;
  min -= pad;
  max += pad;

  const x = (i) => padL + (i * (W - padL - padR)) / (points.length - 1);
  const y = (v) => padT + ((max - v) * (H - padT - padB)) / (max - min);

  for (let i = 0; i <= 4; i++) {
    const v = min + ((max - min) * i) / 4;
    const yy = y(v);
    svg.appendChild(ns("line", { x1: padL, y1: yy, x2: W - padR, y2: yy, class: "grid-line" }));
    const label = ns("text", { x: padL - 6, y: yy + 3, "text-anchor": "end", class: "axis-text" });
    label.textContent = currency === "INDEX" ? fmtNum(v, 1) : fmtAxis(v, currency);
    svg.appendChild(label);
  }

  const zeroY = y(0);
  if (zeroY > padT && zeroY < H - padB) {
    svg.appendChild(
      ns("line", {
        x1: padL,
        y1: zeroY,
        x2: W - padR,
        y2: zeroY,
        stroke: "currentColor",
        "stroke-width": "1",
        "stroke-dasharray": "3 3",
        opacity: "0.35",
      })
    );
  }

  const line = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
  const area = `${line} L${x(points.length - 1).toFixed(1)},${zeroY.toFixed(1)} L${x(0).toFixed(1)},${zeroY.toFixed(1)} Z`;
  svg.appendChild(ns("path", { d: area, class: "series-area" }));
  svg.appendChild(ns("path", { d: line, class: "series-line" }));

  const labelStep = Math.max(1, Math.ceil(points.length / 6));
  points.forEach((p, i) => {
    if (i % labelStep === 0 || i === points.length - 1) {
      const last = i === points.length - 1;
      const t = ns("text", {
        x: x(i),
        y: H - 8,
        "text-anchor": i === 0 ? "start" : last ? "end" : "middle",
        class: "axis-text",
      });
      t.textContent = p.label;
      svg.appendChild(t);
    }
  });

  const last = points[points.length - 1];
  svg.appendChild(ns("circle", { cx: x(points.length - 1), cy: y(last.value), r: 3, class: "dot" }));

  return svg;
}

const DONUT_COLORS = [
  "#2f81f7",
  "#3fb950",
  "#d29922",
  "#f85149",
  "#a371f7",
  "#db61a2",
  "#1f6feb",
  "#238636",
  "#bb8009",
  "#da3633",
];

function donutChart(slices) {
  const size = 200;
  const r = 80;
  const inner = 50;
  const cx = size / 2;
  const cy = size / 2;
  const total = slices.reduce((s, x) => s + x.value, 0);

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("class", "chart");
  svg.setAttribute("style", "max-width:200px;margin:0 auto;min-width:0");

  if (!total) return svg;

  let angle = -Math.PI / 2;
  slices.forEach((s, idx) => {
    const sweep = (s.value / total) * Math.PI * 2;
    const end = angle + sweep;
    const large = sweep > Math.PI ? 1 : 0;
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    const x1 = cx + r * Math.cos(angle);
    const y1 = cy + r * Math.sin(angle);
    const x2 = cx + r * Math.cos(end);
    const y2 = cy + r * Math.sin(end);
    const ix2 = cx + inner * Math.cos(end);
    const iy2 = cy + inner * Math.sin(end);
    const ix1 = cx + inner * Math.cos(angle);
    const iy1 = cy + inner * Math.sin(angle);
    p.setAttribute(
      "d",
      `M${x1},${y1} A${r},${r} 0 ${large} 1 ${x2},${y2} L${ix2},${iy2} A${inner},${inner} 0 ${large} 0 ${ix1},${iy1} Z`
    );
    p.setAttribute("fill", DONUT_COLORS[idx % DONUT_COLORS.length]);
    svg.appendChild(p);
    angle = end;
  });

  return svg;
}

/* ---------- view helpers ---------- */

const box = (title, bodyNodes, headerExtra = null) => {
  const children = [];
  if (title) {
    const h = el("div", { class: "box-header" }, [el("span", { text: title })]);
    if (headerExtra) {
      h.appendChild(el("span", { class: "spacer" }));
      h.appendChild(headerExtra);
    }
    children.push(h);
  }
  for (const n of [].concat(bodyNodes)) children.push(n);
  return el("div", { class: "box" }, children);
};

const blankslate = (title, sub) =>
  el("div", { class: "blankslate" }, [
    el("div", { class: "big", text: title }),
    sub ? el("div", { text: sub }) : null,
  ]);

// value 可以是字串或多幣別的字串陣列；多行時字級縮小，避免在數字中間折行。
const statTile = (label, value, sub, cls) => {
  const lines = [].concat(value);
  const valueBox = el("div", { class: `value mono ${cls || ""}${lines.length > 1 ? " multi" : ""}` });
  for (const line of lines) valueBox.appendChild(el("div", { text: line }));
  return el("div", { class: "stat" }, [
    el("div", { class: "label", text: label }),
    valueBox,
    sub ? el("div", { class: "sub", text: sub }) : null,
  ]);
};

// 每段各自 nowrap：窄螢幕只在段落之間換行，不會把金額或中文詞彙切一半
const subLine = (parts, cls = "row-sub mono") => {
  const node = el("div", { class: cls });
  parts.filter(Boolean).forEach((p, i) => {
    if (i) node.appendChild(document.createTextNode(" · "));
    node.appendChild(el("span", { class: "nw", text: p }));
  });
  return node;
};

// 分段切換的膠囊要從上一次的位置滑過去；每次重繪都會重建節點，所以用選項組合記住上一次選了哪個
const segMemory = new Map();
const segmented = (options, current, onChange) => {
  const wrap = el("div", { class: "seg has-pill" });
  const pill = el("i", { class: "seg-pill", "aria-hidden": "true" });
  wrap.appendChild(pill);
  const key = options.map(([v]) => v).join("|");
  const prev = segMemory.get(key);
  segMemory.set(key, current);
  const buttons = [];
  for (const [value, label] of options) {
    const button = el("button", {
      class: value === current ? "active" : "",
      text: label,
      "aria-pressed": String(value === current),
      onclick: () => onChange(value),
    });
    buttons.push([value, button]);
    wrap.appendChild(button);
  }
  const place = (value, animate) => {
    const target = buttons.find(([v]) => v === value)?.[1];
    if (!target || !target.offsetWidth) return false;
    if (!animate) pill.style.transition = "none";
    pill.style.width = target.offsetWidth + "px";
    pill.style.transform = `translateX(${target.offsetLeft}px)`;
    if (!animate) { pill.offsetWidth; pill.style.transition = ""; }
    return true;
  };
  // 節點掛上畫面後才量得到寬度：先放在上一次的位置，下一格再滑到目前選項
  requestAnimationFrame(() => {
    if (!place(prev ?? current, false)) { wrap.classList.remove("has-pill"); return; }
    if (prev !== undefined && prev !== current) requestAnimationFrame(() => place(current, true));
  });
  if (typeof ResizeObserver === "function") new ResizeObserver(() => place(current, false)).observe(wrap);
  return wrap;
};

/* ---------- 滾動數字 ---------- */

// 數值改變時每一位數字捲到新值，動畫結束後換回純文字：讀屏、複製與搜尋都只看到真正的數字
const ROLL_MS = 1100;
function rollText(node, from, to) {
  const isD = (c) => c >= "0" && c <= "9";
  if (!node || from === to || !/\d/.test(to) || from.length !== to.length) return;
  if ([...to].some((c, i) => isD(c) !== isD(from[i]))) return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const roll = el("span", { class: "roll", "aria-hidden": "true" });
  [...to].forEach((c, i) => {
    if (!isD(c)) { roll.appendChild(el("span", { text: c })); return; }
    const stack = el("span", { class: "st", style: `transform:translateY(${-from[i] * 10}%);transition-delay:${(to.length - 1 - i) * 45}ms` },
      Array.from({ length: 10 }, (_, d) => el("i", { text: String(d) })));
    roll.appendChild(el("span", { class: "dg" }, [stack]));
  });
  node.replaceChildren(el("span", { class: "roll-sr", text: to }), roll);
  roll.offsetWidth;
  [...to].forEach((c, i) => { if (isD(c)) roll.children[i].firstChild.style.transform = `translateY(${-c * 10}%)`; });
  setTimeout(() => { if (node.isConnected && node.contains(roll)) node.textContent = to; }, ROLL_MS);
}

// 卡片數字放不下時逐級縮小字級：數字寬度取決於使用者電腦上的等寬字型，CSS 預估不準，
// 用實際量到的寬度判斷才不會把最後一位切掉
function fitStatValues(root) {
  for (const value of root.querySelectorAll(".stat .value")) {
    value.style.fontSize = "";
    const lines = [...value.children];
    if (!lines.length || !value.clientWidth) continue;
    let size = parseFloat(getComputedStyle(value).fontSize);
    while (size > 12 && lines.some((line) => line.scrollWidth > value.clientWidth + 0.5)) {
      size -= 1;
      value.style.fontSize = size + "px";
    }
  }
}
let fitTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => { const view = document.getElementById("view"); if (view) fitStatValues(view); }, 120);
});

const rollMemory = new Map();
function enhanceView(view, route, routeChanged) {
  fitStatValues(view);
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (routeChanged && !reduce) {
    [...view.querySelectorAll(".stat, .box, .flash, .ov-head, .ov-row")].forEach((n, i) => n.style.setProperty("--i", i));
    view.classList.remove("view-enter");
    view.offsetWidth;
    view.classList.add("view-enter");
    setTimeout(() => view.classList.remove("view-enter"), 1400);
  }
  for (const stat of view.querySelectorAll(".stat")) {
    const label = stat.querySelector(".label")?.textContent;
    const lines = stat.querySelectorAll(".value > div");
    lines.forEach((line, i) => {
      const key = `${route}|${label}|${i}`;
      const to = line.textContent;
      const from = rollMemory.get(key);
      rollMemory.set(key, to);
      if (!routeChanged && from !== undefined) rollText(line, from, to);
    });
  }
  for (const node of view.querySelectorAll("[data-roll]")) {
    const key = `${route}|${node.dataset.roll}`;
    const to = node.textContent;
    const from = rollMemory.get(key);
    rollMemory.set(key, to);
    if (!routeChanged && from !== undefined) rollText(node, from, to);
  }
}

// 送出按鈕的三段狀態：原文字 → 轉圈「處理中」 → 打勾「完成」
function buttonState(button, stateName, text) {
  if (!button) return;
  button.classList.remove("is-busy", "is-done");
  if (stateName === "busy") { button.dataset.busy = text || "處理中"; button.classList.add("is-busy"); }
  if (stateName === "done") { button.dataset.done = text || "完成"; button.classList.add("is-done"); }
}

/* ---------- 通知 ---------- */

// 匯入這類要等一陣子的動作，完成時使用者可能已經捲走或切到別頁，畫面角落跳一則通知
function toast(title, sub = "", kind = "ok") {
  let stack = document.getElementById("toasts");
  if (!stack) {
    stack = el("div", { id: "toasts", class: "toasts", role: "status", "aria-live": "polite" });
    document.body.appendChild(stack);
  }
  const icon = kind === "danger" ? "!" : kind === "info" ? "i" : "✓";
  const node = el("div", { class: `toast ${kind}` }, [el("i", { "aria-hidden": "true", text: icon }),
    el("div", {}, [title, sub ? el("small", { text: sub }) : null])]);
  const close = () => {
    if (!node.isConnected) return;
    node.classList.add("bye");
    setTimeout(() => node.remove(), 380);
  };
  node.addEventListener("click", close);
  stack.prepend(node);
  [...stack.children].slice(3).forEach((n) => n.remove());
  setTimeout(close, kind === "danger" ? 9000 : 5000);
  return node;
}

/* ---------- 數量加減 ---------- */

// 包住原本的數字輸入框：仍可直接打字（美股零股），− / + 每次加減 1，按住會越加越快
function stepper(input, { step = 1, onChange } = {}) {
  const change = (dir) => {
    const cur = Number(input.value) || 0;
    const next = Math.max(0, Math.round((cur + dir * step) * 1e6) / 1e6);
    input.value = String(next);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    minus.disabled = next <= 0;
  };
  const hold = (button, dir) => {
    let timer = null;
    const stop = () => { clearTimeout(timer); timer = null; };
    button.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      change(dir);
      let delay = 420;
      const again = () => { change(dir); delay = Math.max(60, delay * 0.8); timer = setTimeout(again, delay); };
      timer = setTimeout(again, delay);
    });
    for (const type of ["pointerup", "pointerleave", "pointercancel"]) button.addEventListener(type, stop);
    // 鍵盤（Enter / 空白鍵）觸發的 click 沒有 pointerdown
    button.addEventListener("click", (ev) => { if (ev.detail === 0) change(dir); });
  };
  const minus = el("button", { type: "button", class: "step-btn", "aria-label": "減少", text: "−" });
  const plus = el("button", { type: "button", class: "step-btn", "aria-label": "增加", text: "+" });
  hold(minus, -1);
  hold(plus, 1);
  input.addEventListener("input", () => { minus.disabled = !(Number(input.value) > 0); onChange?.(); });
  minus.disabled = !(Number(input.value) > 0);
  return el("div", { class: "stepper" }, [minus, input, plus]);
}

/* ---------- 市場鏡片 ---------- */

const MARKET_LABEL = { all: "全部", TW: "台股", US: "美股" };

const inMarket = (x) => viewOptions.market === "all" || x.market === viewOptions.market;

// 每一頁的內容第一列都是這個控制項，位置固定才會像全站共用的鏡片而不是某頁的篩選器。
// 不做成 tabnav 下方的常駐橫條：分頁列在 375px 已經要橫向滑，再多一條會壓縮到內容，
// 而提醒與報表兩頁本來就不該被市場篩選，常駐橫條在那裡只會是誤導。
const marketBar = () =>
  el("div", { class: "lens" }, [
    segmented(
      [
        ["TW", "台股"],
        ["US", "美股"],
        ["all", "全部"],
      ],
      viewOptions.market,
      (v) => {
        viewOptions.market = v;
        viewOptions.ledgerPage = 1;
        render();
      }
    ),
  ]);

const marketHint = () =>
  viewOptions.market === "all"
    ? null
    : `目前只看${MARKET_LABEL[viewOptions.market]}，切換上方的市場可以看其他部位`;

const filteredBlank = (title, sub) => blankslate(title, marketHint() || sub);

/* ---------- 匯率說明 ---------- */

// 換算後的數字會隨匯率變動，不能悄悄折進總額裡：用到哪個匯率、什麼時候更新的都要看得到。
const fxAppliedNote = () => {
  const d = state.fx.USDTWD;
  const meta = [d.updatedAt ? `${fmtDate(d.updatedAt)} 更新` : null, d.source].filter(Boolean).join(" · ");
  return el("div", { class: "fx-note" }, [
    el("span", { text: "美股已換算併入台幣：" }),
    el("span", { class: "rate mono nw", text: `1 USD = ${fmtMoney(d.rate, "TWD", 3)}` }),
    meta ? el("span", { class: "nw", text: `（${meta}）` }) : null,
  ]);
};

const fxMissingNote = () =>
  el("div", {
    class: "flash",
    text:
      "缺少 USD/TWD 匯率，美股金額維持原幣別分開顯示。匯率由每日同步寫入 fx/USDTWD，" +
      "還沒寫入前不會自行推估，以免總額看起來正常卻是假的。",
  });

/* ---------- views ---------- */

const viewOptions = {
  // 市場是全站共用的鏡片，不是單一頁面的篩選器，換頁後要保持不變
  market: "all",
  chartBucket: "month",
  chartCurrency: null,
  exposureMode: "symbol",
  exposureCurrency: null,
  reportYear: null,
  ledgerQuery: "",
  ledgerYear: "all",
  ledgerMonth: "all",
  ledgerPage: 1,
};

function viewDashboard() {
  const positions = allPositions().filter(inMarket);
  const lots = allRealized().filter(inMarket);
  const frag = document.createDocumentFragment();
  frag.appendChild(marketBar());
  if (state.trades.some((t) => t.broker === "schwab")) {
    const fresh = schwabImportFreshness({ runs: state.importRuns, trades: state.trades });
    if (fresh.stale) {
      frag.appendChild(el("div", { class: "flash", role: "status", text:
        `距上次嘉信匯入已 ${fresh.ageDays ?? "?"} 天（超過 ${SCHWAB_IMPORT_STALE_DAYS} 天）：美股交易、配息與選擇權可能缺漏，` +
        "請從嘉信匯出交易紀錄 JSON，到「匯入」頁匯入（重複匯入不會產生重複資料）。" }));
    }
  }

  const cost = sumByCurrency(positions, (p) => p.totalCost);
  const unreal = {};
  const value = {};
  const valuedCost = {}; // 只累計「有現價因此估得出市值」的部位成本，報酬率才不會拿不同母體相比
  let missingQuotes = 0;
  for (const p of positions) {
    if (p.unrealizedPnl === null) {
      missingQuotes++;
    } else {
      unreal[p.currency] = (unreal[p.currency] || 0) + p.unrealizedPnl;
      value[p.currency] = (value[p.currency] || 0) + p.marketValue;
      valuedCost[p.currency] = (valuedCost[p.currency] || 0) + p.totalCost;
    }
  }
  const realizedAll = sumByCurrency(lots, (l) => l.pnl);
  const thisYear = new Date().getFullYear();
  const realizedYear = sumByCurrency(
    lots.filter((l) => l.sellDate.getFullYear() === thisYear),
    (l) => l.pnl
  );
  const brokerDividends = brokerDividendTotals().filter(inMarket);
  const manualDividends = state.dividends.filter(inMarket);
  const brokerDividendCount = brokerDividends.length;
  const dividendTotal = sumByCurrency([...manualDividends, ...brokerDividends], (d) => d.amount);
  // 永豐的已實現損益與未實現損益都已經含持有期間配息（SCHEMA.md「pnl 已含配息」），
  // 配息卡片只是另外列出，不能再跟損益相加。
  const dividendsInPnl = sumByCurrency(brokerDividends, (d) => d.amount);
  const hasSinopacRealized = lots.some((l) => l.source === "sinopac");

  // 只看單一市場時整頁就是同一種幣別，直接用原幣顯示；只有「全部」才需要換算成台幣。
  const maps = [cost, unreal, value, valuedCost, realizedAll, realizedYear, dividendTotal];
  const crossCurrency =
    viewOptions.market === "all" && maps.some((m) => Object.keys(m).some((c) => c !== "TWD"));
  const converted = crossCurrency && usdTwdRate() !== null;

  const zeroCurrency = viewOptions.market === "US" ? "USD" : "TWD";
  const tileValue = (byCurrency) => {
    const twd = converted ? sumTwd(byCurrency) : null;
    return twd === null ? fmtMultiLines(byCurrency, 0, zeroCurrency) : fmtMoney(twd, "TWD");
  };
  const tileClass = (byCurrency) => {
    const twd = converted ? sumTwd(byCurrency) : null;
    return pnlClass(twd === null ? byCurrency[dominantCurrency(byCurrency)] || 0 : twd);
  };

  // 換算後的損益只能跟同樣換算過的成本比，不然報酬率會拿台幣損益除以混幣別成本。
  // 用未實現損益而不是「市值 − 成本」：永豐的損益已扣預估費用與稅、並含配息，要和下面那一格一致。
  const unrealTwd = converted ? sumTwd(unreal) : null;
  const valuedCostTwd = converted ? sumTwd(valuedCost) : null;
  const mainCurrency = dominantCurrency(value);
  const inTwd = unrealTwd !== null && valuedCostTwd !== null;
  const returnPnl = inTwd ? unrealTwd : unreal[mainCurrency] || 0;
  const returnCost = inTwd ? valuedCostTwd : valuedCost[mainCurrency] || 0;
  const returnPct = returnCost ? (returnPnl / returnCost) * 100 : null;
  const valueSub = [
    `${positions.length - missingQuotes} 檔已估值`,
    returnPct === null ? null : `報酬率 ${returnPct > 0 ? "+" : ""}${fmtNum(returnPct, 1)}%`,
  ]
    .filter(Boolean)
    .join(" · ");

  // 跟前一份快照比的持股價格變動（全部市場一起算，不受市場鏡片影響會誤導，所以只在「全部」顯示）
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const prevSnapshot = [...state.snapshots].reverse().find((s) => String(s.date) < today);
  const daily = viewOptions.market === "all" && prevSnapshot ? dailyPriceChange(prevSnapshot, allPositions(), usdTwdRate()) : null;

  const grid = el("div", { class: "stat-grid" }, [
    statTile("目前市值", Object.keys(value).length ? tileValue(value) : "—", valueSub),
    daily ? statTile(`較 ${daily.since.slice(5)} 價格變動`, fmtMoney(daily.changeTwd, "TWD"),
      `${daily.changePct > 0 ? "+" : ""}${fmtNum(daily.changePct, 2)}% · ${daily.covered} 檔` +
      (daily.skipped ? `，${daily.skipped} 檔無法比較` : "") + " · 不含當日買賣與匯率", pnlClass(daily.changeTwd)) : null,
    statTile("持股成本", tileValue(cost), `${positions.length} 檔`),
    statTile(
      "未實現損益",
      Object.keys(unreal).length ? tileValue(unreal) : "—",
      missingQuotes ? `${missingQuotes} 檔沒有現價，未計入` : "已全部估值",
      tileClass(unreal)
    ),
    statTile(`${thisYear} 已實現`, tileValue(realizedYear), hasSinopacRealized ? "台股已含持有期間配息" : null, tileClass(realizedYear)),
    statTile("累計已實現", tileValue(realizedAll), `${lots.length} 筆平倉` + (hasSinopacRealized ? " · 台股已含配息" : ""), tileClass(realizedAll)),
    // 永豐配息沒有發放日期，無法歸到某一年，所以這裡用累計而不是年度，
    // 否則明明有幾十萬配息卻顯示「今年 NT$0」，會讓人以為資料沒同步到。
    statTile(
      "累計配息",
      tileValue(dividendTotal),
      brokerDividendCount
        ? `永豐 ${brokerDividendCount} 檔（無日期，${tileValue(dividendsInPnl)} 已含在損益裡，勿重複相加）· 手動 ${manualDividends.length} 筆`
        : `${manualDividends.length} 筆紀錄`
    ),
  ]);
  if (overviewLayout() === "classic") {
    frag.appendChild(grid);
  } else {
    frag.appendChild(el("div", { class: "ov-top" }, [overviewHero({
      valueText: Object.keys(value).length ? [].concat(tileValue(value)) : null,
      daily, returnPct, valuedCount: positions.length - missingQuotes, missingQuotes,
    }), overviewLedger([
      { label: "持股成本", value: tileValue(cost), note: `${positions.length} 檔` },
      { label: "未實現損益", value: Object.keys(unreal).length ? tileValue(unreal) : "—", cls: tileClass(unreal),
        note: missingQuotes ? `${missingQuotes} 檔沒有現價，未計入` : "全部持股都有現價" },
      { label: `${thisYear} 已實現`, value: tileValue(realizedYear), cls: tileClass(realizedYear),
        note: hasSinopacRealized ? "台股已含持有期間配息" : null },
      { label: "累計已實現", value: tileValue(realizedAll), cls: tileClass(realizedAll),
        note: `${lots.length} 筆平倉` + (hasSinopacRealized ? "，台股已含配息" : "") },
      { label: "累計配息", value: tileValue(dividendTotal),
        note: brokerDividendCount
          ? `永豐 ${brokerDividendCount} 檔沒有發放日期，其中 ${[].concat(tileValue(dividendsInPnl)).join("、")} 已含在損益裡，勿重複相加；手動 ${manualDividends.length} 筆`
          : `${manualDividends.length} 筆紀錄` },
    ])]));
  }

  if (crossCurrency) frag.appendChild(converted ? fxAppliedNote() : fxMissingNote());

  const recentRealized = lots.slice(0, 5);
  frag.appendChild(
    box(
      "最近平倉",
      recentRealized.length ? recentRealized.map(realizedRow) : filteredBlank("尚無平倉紀錄"),
      el("a", { href: "#/realized", text: "全部", class: "mono" })
    )
  );

  const recentManual = state.trades.filter(inMarket).slice(0, 3);
  if (recentManual.length) {
    frag.appendChild(
      box(
        "最近手動交易",
        recentManual.map(tradeRow),
        el("a", { href: "#/ledger", text: "全部", class: "mono" })
      )
    );
  }

  // 提醒不受市場鏡片影響（提醒頁本身也沒有市場篩選），這裡跟著保持完整清單
  const upcoming = upcomingEvents().slice(0, 5);
  frag.appendChild(
    box(
      "近期提醒",
      upcoming.length ? upcoming.map(eventRow) : blankslate("近期沒有除權息或財報日"),
      el("a", { href: "#/reminders", text: "全部", class: "mono" })
    )
  );

  frag.appendChild(el("p", { class: "ov-switch" }, [
    phoneWidth() ? el("button", { type: "button", class: "btn-link", text: "改用新版畫面（日誌、色塊、動效）",
      onclick: () => { setAppLayout("new"); render(); } }) : null,
    el("button", { type: "button", class: "btn-link",
      text: overviewLayout() === "classic" ? "改用新版總覽" : "換回原版總覽（六張卡片）",
      onclick: () => { setOverviewLayout(overviewLayout() === "classic" ? "new" : "classic"); render(); } }),
  ]));

  return frag;
}

/* ---------- 手機新版畫面 ---------- */

// 新舊兩套版面並存，偏好存在這台裝置上；新版只給手機寬度，電腦維持原本版面
const APP_LAYOUT_KEY = "sj-layout";
let appLayoutMemory = null;
const phoneQuery = window.matchMedia?.("(max-width: 700px)");
const phoneWidth = () => !!phoneQuery?.matches;
function appLayout() {
  let stored = appLayoutMemory;
  try { stored = localStorage.getItem(APP_LAYOUT_KEY) ?? stored; } catch { /* 用記憶體的值 */ }
  return stored === "classic" ? "classic" : "new";
}
function setAppLayout(v) {
  appLayoutMemory = v;
  try { localStorage.setItem(APP_LAYOUT_KEY, v); } catch { /* 只影響這次 */ }
}
const motionOn = () => phoneWidth() && appLayout() === "new";
phoneQuery?.addEventListener?.("change", () => render());

const cashNow = () => (state.cashBalance ? cashStatus(state.cashBalance, new Date(), { brokerCash: state.brokerCash, schwabCash: schwabCashInfo(),
  activity: cashActivity({ trades: state.trades, dividends: state.dividends, lots: state.lots, realized: state.realized, cashflows: state.cashflows, options: state.options }) }) : null);

// 需要使用者處理的事。舊版散在各頁頂端的黃色提示，新版集中在「更多」與日誌右上角。
function todoItems() {
  const out = [];
  const age = syncAgeDays();
  if (age !== null && age > SYNC_STALE_DAYS) out.push({ id: "sync", title: `已經 ${Math.floor(age)} 天沒有同步`,
    text: "持股和現價可能是舊的。到 GitHub 的 Actions 確認「Sync Trading Data」有沒有被停用或失敗。" });
  if (blockingImports(state.importRuns).length) out.push({ id: "import", title: "每日紀錄暫停中",
    text: "有一次匯入沒有完成，處理好之前不會存每天的市值。可以重新匯入同一個檔案，或撤銷那次匯入。", href: "#/trash", action: "處理" });
  if (state.trades.some((t) => t.broker === "schwab")) {
    const fresh = schwabImportFreshness({ runs: state.importRuns, trades: state.trades });
    if (fresh.stale) out.push({ id: "schwab", title: "匯入嘉信", text: `上次匯入是 ${fresh.ageDays ?? "?"} 天前，美股交易和股利可能有缺。`, href: "#/ledger", action: "匯入" });
  }
  if (state.cashBalance) {
    const cash = cashNow();
    const lack = [["TWD", "台幣"], ["USD", "美元"]].filter(([c]) => !cash[c].ok).map(([, name]) => name);
    if (lack.length) out.push({ id: "cash", title: `確認${lack.join("和")}現金`, text: "上次確認之後有變動或太久了，確認後總資產才算得準。", href: "#/cashflows", action: "確認" });
  }
  const noPrice = allPositions().filter((p) => p.marketValue === null && (p.shares === null || p.shares > 0));
  if (noPrice.length) out.push({ id: "price", title: `${noPrice.length} 檔沒有現價`,
    text: noPrice.slice(0, 3).map((p) => symbolName(p.symbol, p.market) || p.symbol).join("、") + (noPrice.length > 3 ? " 等" : "") + "，沒有算進市值。",
    href: "#/stock/" + encodeURIComponent(holdingKey(noPrice[0].market, noPrice[0].symbol)), action: "看看" });
  const wrongMarket = wrongMarketGroups();
  if (wrongMarket.length) out.push({ id: "market", title: "有交易可能選錯市場", text: wrongMarket.map((g) => g.symbol).join("、"), node: () => wrongMarketFlash(wrongMarket) });
  const issues = [...computeBook(state.trades).issues.map((i) => `${i.symbol} ${i.message}`),
    ...state.positions.filter((p) => p.totalCost === null).map((p) => `${p.symbol} 券商尚未提供完整成本`)];
  if (issues.length) out.push({ id: "issues", title: "有持股資料不完整", text: issues.join("；") + "。沒有計入成本和損益，原始交易還在。", href: "#/ledger", action: "查看" });
  return out;
}

const syncText = () => document.getElementById("syncBadge")?.textContent || "—";
const toggleTheme = () => applyTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark");
// 「更多」每一列展開後的預覽。{ a 名稱, b 數值, n 有給就畫長條, tone 紅綠 }
const previews = {
  exposure() {
    const bySector = new Map();
    let total = 0;
    for (const p of allPositions()) {
      const v = toTwd(p.marketValue, p.currency);
      if (v === null) continue;
      const name = sectorOf(p.symbol, p.market);
      bySector.set(name, (bySector.get(name) || 0) + v); total += v;
    }
    const top = [...bySector].sort((a, b) => b[1] - a[1]).slice(0, 5);
    return top.length ? top.map(([a, v]) => ({ a, b: fmtNum((v / total) * 100, 1) + "%", n: v })) : [{ a: "還沒有可以換算的市值", b: "" }];
  },
  snapshots: () => (state.snapshots.length ? state.snapshots.slice(-4).reverse().map((s) => ({ a: s.date.slice(5).replace("-", "/"),
    b: fmtMoney(s.knownHoldingsValueTwd ?? null) + (s.holdingsComplete ? "" : "（部分）") })) : [{ a: "還沒有快照", b: "" }]),
  dividends() {
    const rows = [...state.dividends.map((d) => ({ ...d })), ...brokerDividendTotals()], by = new Map();
    for (const d of rows) { const v = toTwd(d.amount, d.currency); if (v === null) continue; const k = symbolName(d.symbol, d.market) || d.symbol; by.set(k, (by.get(k) || 0) + v); }
    const top = [...by].sort((a, b) => b[1] - a[1]).slice(0, 5);
    return top.length ? top.map(([a, v]) => ({ a, b: fmtMoney(v), n: v })) : [{ a: "還沒有股利紀錄", b: "" }];
  },
  options() {
    const open = state.options.filter((o) => o.status === "open" && !o.staleOpen).slice(0, 4);
    return open.length ? open.map((o) => ({ a: `${o.underlying} ${o.kind === "C" ? "買權" : "賣權"} ${fmtNum(o.strike, 0)}`, b: `${o.expiry.slice(5).replace("-", "/")} 到期` })) : [{ a: "目前沒有未平倉", b: "" }];
  },
  stats() {
    const lots = allRealized(), wins = lots.filter((l) => l.pnl > 0), losses = lots.filter((l) => l.pnl < 0), held = lots.filter((l) => l.holdingDays !== null);
    if (!lots.length) return [{ a: "還沒有平倉紀錄", b: "" }];
    return [{ a: "勝率", b: fmtNum((wins.length / lots.length) * 100, 0) + "%" }, { a: "賺的／賠的", b: `${wins.length} 筆／${losses.length} 筆` },
      { a: "平均持有", b: held.length ? fmtNum(held.reduce((s, l) => s + l.holdingDays, 0) / held.length, 0) + " 天" : "—" }];
  },
  ledger() {
    const rows = allTransactions().filter((t) => t.date).slice(0, 4);
    return rows.length ? rows.map((t) => ({ a: `${fmtDate(t.date).slice(5).replace("-", "/")} ${t.side === "buy" ? "買進" : "賣出"} ${symbolName(t.symbol, t.market) || t.symbol}`,
      b: t.amount !== null ? fmtMoney(t.amount, t.currency) : t.pnl !== null ? "損益 " + fmtMoney(t.pnl, t.currency) : "—" })) : [{ a: "還沒有交易", b: "" }];
  },
  cash() {
    const cash = cashNow();
    if (!cash) return [{ a: "還沒有確認過現金餘額", b: "" }];
    return [["TWD", "台幣"], ["USD", "美元"]].map(([c, a]) => ({ a, b: cash[c].ok ? fmtMoney(cash[c].amount, c, c === "USD" ? 2 : 0) : "待確認" }));
  },
  reminders() {
    const next = upcomingEvents().slice(0, 4);
    return next.length ? next.map((e) => ({ a: symbolName(e.symbol, e.market) || e.symbol, b: `${e.type === "earnings" ? "財報" : "除權息"} ${fmtDate(e.eventDate).slice(5).replace("-", "/")}` })) : [{ a: "近期沒有除權息或財報", b: "" }];
  },
};
function moreGroups() {
  const upcoming = () => upcomingEvents().length;
  const openOptions = () => state.options.filter((o) => o.status === "open" && !o.staleOpen).length;
  return [
    ["資產", [{ title: "曝險", href: "#/exposure", preview: previews.exposure, value: () => { const top = previews.exposure()[0]; return top.n ? `${top.a}最多` : ""; } },
      { title: "資產快照", href: "#/snapshots", preview: previews.snapshots, value: () => (state.snapshots.length ? `最近 ${state.snapshots.at(-1).date.slice(5).replace("-", "/")}` : "") },
      { title: "股利", href: "#/dividends", preview: previews.dividends }, { title: "選擇權", href: "#/options", preview: previews.options, value: () => (openOptions() ? `${openOptions()} 個未平倉` : "沒有未平倉") }]],
    ["績效", [{ title: "投資績效", href: "#/performance" }, { title: "交易統計", href: "#/stats", preview: previews.stats }]],
    ["核對", [{ title: "交易紀錄與匯入", href: "#/ledger", preview: previews.ledger, more: "看全部、修改或匯入" }, { title: "入出金與現金", href: "#/cashflows", preview: previews.cash, more: "確認現金或記入出金" },
      { title: "對帳中心", href: "#/reconciliation" }, { title: "提醒", href: "#/reminders", preview: previews.reminders, value: () => (upcoming() ? `${upcoming()} 件` : "近期沒有") }]],
    ["工具", [{ title: "匯入紀錄與垃圾桶", href: "#/trash" }, { title: "我的帳號與備份", href: "#/account" },
      ...(session.owner ? [{ title: "設定", href: "#/settings" }] : [])]],
    ["這個 App", [{ title: "同步", run: () => {}, value: syncText },
      { title: "佈景", run: toggleTheme, value: () => (document.documentElement.getAttribute("data-theme") === "dark" ? "深色" : "淺色") },
      { title: "換回舊版面", run: () => { setAppLayout("classic"); location.hash = "#/"; render(); }, value: () => "隨時可以再換回來" },
      { title: "登出", run: () => { if (confirm("要登出嗎？")) document.getElementById("signOutBtn").click(); } }]],
  ];
}

let motionInstance = null;
const motion = () => (motionInstance ??= createMotion({
  el, state, fmtMoney, fmtNum, fmtShares, fmtDate, symbolName, sectorOf, usdTwdRate, toTwd, quoteFor, holdingKey, saveQuote, toast,
  allPositions, allTransactions, todos: todoItems, moreGroups,
  sourceLabel: (p) => [SOURCE_LABEL[p.source] || p.source, p.cond && p.cond !== "Cash" ? COND_LABEL[p.cond] || p.cond : null].filter(Boolean).join(" "),
  searchLedger: (symbol) => { viewOptions.ledgerQuery = symbol; viewOptions.ledgerPage = 1; viewOptions.ledgerYear = viewOptions.ledgerMonth = "all"; },
  allRealized, saveManualTrade, stepper, guessMarket,
}));
window.addEventListener("resize", () => { if (motionInstance && document.body.classList.contains("mo")) motionInstance.resize(); });

/* ---------- 總覽新版：一句話開頭 + 帳本式清單 ---------- */

// 版面偏好存在這台裝置上；原版六張卡片的程式完整保留，隨時可以換回去
// 瀏覽器不讓存（無痕模式等）時退回記在記憶體，切換仍然有效，只是重開 App 會回到新版
const OVERVIEW_LAYOUT_KEY = "sj-overview-layout";
let overviewLayoutMemory = null;
function overviewLayout() {
  let stored = overviewLayoutMemory;
  try { stored = localStorage.getItem(OVERVIEW_LAYOUT_KEY) ?? stored; } catch { /* 用記憶體的值 */ }
  return stored === "classic" ? "classic" : "new";
}
function setOverviewLayout(v) {
  overviewLayoutMemory = v;
  try { localStorage.setItem(OVERVIEW_LAYOUT_KEY, v); } catch { /* 只影響這次 */ }
}

// 一根小 K 棒：紅漲綠跌，跟 App 標誌同一個造型
function candleGlyph(change) {
  const up = change > 0, flat = change === 0;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 12 28");
  svg.setAttribute("class", `ov-candle ${flat ? "muted" : up ? "gain" : "loss"}`);
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = `<rect x="5.25" y="1" width="1.5" height="26" rx=".75" fill="currentColor"/>` +
    `<rect x="1" y="${up ? 6 : 9}" width="10" height="${flat ? 2 : 13}" rx="2" fill="currentColor"/>`;
  return svg;
}

function overviewHero({ valueText, daily, returnPct, valuedCount, missingQuotes }) {
  const line = el("h1", { class: "ov-hero" });
  if (!valueText) {
    line.append("還沒有可估值的持股");
  } else {
    line.append("持股市值 ");
    valueText.forEach((t, i) => {
      if (i) line.append("、");
      line.appendChild(el("strong", { class: "ov-num", "data-roll": `hero-value-${i}`, text: t }));
    });
    if (daily) {
      const change = daily.changeTwd;
      line.append("，");
      line.appendChild(el("span", { class: `ov-change ${pnlClass(change)}` }, [
        candleGlyph(change),
        `比 ${daily.since.slice(5).replace("-", "/")} ${change > 0 ? "多" : change < 0 ? "少" : "持平"} `,
        change ? el("span", { class: "ov-num", "data-roll": "hero-change", text: fmtMoney(Math.abs(change), "TWD") }) : null,
      ]));
    }
  }
  const facts = [];
  if (returnPct !== null) facts.push(`有現價的持股報酬率 ${returnPct > 0 ? "+" : ""}${fmtNum(returnPct, 1)}%`);
  if (daily) facts.push(`今天價格變動 ${daily.changePct > 0 ? "+" : ""}${fmtNum(daily.changePct, 2)}%，涵蓋 ${daily.covered} 檔` +
    (daily.skipped ? `（${daily.skipped} 檔無法比較）` : "") + "，不含當日買賣與匯率");
  const sub = el("p", { class: "ov-sub", text: facts.join("；") + (facts.length ? "。" : "") });
  const warn = missingQuotes
    ? el("p", { class: "ov-warn", text: `${missingQuotes} 檔沒有現價，沒有算進市值；另外 ${valuedCount} 檔已估值。` })
    : null;
  return el("section", { class: "ov-head" }, [line, sub, warn]);
}

function overviewLedger(rows) {
  return el("div", { class: "box ov-ledger" }, rows.map((r) => {
    const lines = [].concat(r.value);
    return el("div", { class: "ov-row" }, [
      el("div", { class: "ov-row-label" }, [el("span", { text: r.label }), r.note ? el("small", { text: r.note }) : null]),
      el("div", { class: `ov-row-value ${r.cls || ""}` },
        lines.map((t, i) => el("div", { class: "ov-num", "data-roll": `ledger-${r.label}-${i}`, text: t }))),
    ]);
  }));
}

const brokerLabel = { sinopac: "永豐", schwab: "嘉信", manual: "手動" };

function tradeRow(t) {
  const amount = t.quantity * t.price;
  return el("div", { class: "box-row" }, [
    el("div", { class: "row-main" }, [
      el("div", { class: "row-title" }, [
        symbolLabel(t.symbol, t.market),
        el("span", { class: `label-pill ${t.side}`, text: t.side === "buy" ? "買" : "賣" }),
        t.note ? el("span", { class: "label-pill", text: "備註" }) : null,
      ]),
      el("div", {
        class: "row-sub",
        text: `${fmtDate(t.tradeDate)} · ${brokerLabel[t.broker] || t.broker} · ${fmtShares(t.quantity)} 股 @ ${fmtNum(t.price)}`,
      }),
    ]),
    el("div", { class: "row-right" }, [
      el("div", { class: "mono", text: fmtMoney(amount, t.currency) }),
      el("div", { class: "row-sub mono", text: `費 ${fmtNum(t.fee + t.tax, 0)}` }),
    ]),
  ]);
}

function eventRow(e) {
  const days = Math.ceil((e.eventDate.getTime() - Date.now()) / DAY_MS);
  return el("div", { class: "box-row" }, [
    el("div", { class: "row-main" }, [
      el("div", { class: "row-title" }, [
        symbolLabel(e.symbol, e.market),
        el("span", {
          class: `label-pill ${e.type === "earnings" ? "accent" : ""}`,
          text: e.type === "earnings" ? "財報" : "除權息",
        }),
      ]),
      el("div", { class: "row-sub", text: fmtDate(e.eventDate) }),
    ]),
    el("div", { class: "row-right mono muted", text: days <= 0 ? "今天" : `${days} 天` }),
  ]);
}

function positionRow(p) {
  const u = p.unrealizedPnl;
  const pct = u !== null && p.totalCost ? (u / p.totalCost) * 100 : null;

  const subs = [
    subLine([`${p.shares === null ? "—" : fmtShares(p.shares)} 股`, `均價 ${fmtNum(p.avgCost)}`]),
    subLine([
      `成本 ${fmtMoney(p.totalCost, p.currency)}`,
      p.marketValue === null ? null : `市值 ${fmtMoney(p.marketValue, p.currency)}`,
    ]),
  ];

  if (p.source === "sinopac" && (p.earliestEntryDate || p.exDividends)) {
    subs.push(
      subLine(
        [
          p.earliestEntryDate ? `最早進場 ${fmtDate(p.earliestEntryDate)}` : null,
          p.exDividends ? `累計配息 ${fmtMoney(p.exDividends, p.currency)}` : null,
        ],
        "row-sub"
      )
    );
  }

  // 只有永豐部位的現價是同步寫進來的，其餘（手動、嘉信匯入）都沒有自動來源，要能手填
  // 同步抓得到的現價顯示唯讀（手改了下次同步也會被蓋回去）；
  // 抓不到的（債券 CUSIP、下市股）與手填過的才給輸入框，讓使用者能自己填或改錯字。
  const quote = quoteFor(p.market, p.symbol);
  const priceIsManual = !quote || quote.source === "manual";
  const priceNode =
    priceIsManual
      ? el("input", {
          class: "price-input mono",
          type: "number",
          step: "0.01",
          inputmode: "decimal",
          placeholder: "現價",
          value: p.lastPrice ? String(p.lastPrice) : "",
          onchange: (ev) => {
            const v = parseFloat(ev.target.value);
            if (!isNaN(v) && v > 0) saveQuote(p.market, p.symbol, v);
          },
        })
      : el("div", { class: "price-static mono", text: `現價 ${fmtNum(p.lastPrice)}` });

  // 現價與損益放在標題那一行的右側，明細行才能用滿整個寬度。
  // 之前現價是獨立的右欄，會把明細擠成每個詞一行、還出現落單的分隔點。
  return el("div", { class: "box-row" }, [
    el("div", { class: "row-main" }, [
      el("div", { class: "row-head" }, [
        el("div", { class: "row-title" }, [
          symbolLabel(p.symbol, p.market),
          el("span", { class: "label-pill", text: p.market }),
          el("span", { class: `label-pill src-${p.source}`, text: SOURCE_LABEL[p.source] || p.source }),
          p.cond && p.cond !== "Cash"
            ? el("span", { class: "label-pill", text: COND_LABEL[p.cond] || p.cond })
            : null,
        ]),
        el("div", { class: "row-head-right" }, [
          priceNode,
          el("div", {
            class: `mono ${u === null ? "muted" : pnlClass(u)}`,
            text:
              u === null
                ? "—"
                : `${fmtMoney(u, p.currency)}${pct === null ? "" : ` (${pct > 0 ? "+" : ""}${fmtNum(pct, 1)}%)`}`,
          }),
        ]),
      ]),
      ...subs,
    ]),
  ]);
}

function viewPositions() {
  const positions = allPositions().filter(inMarket);
  const frag = document.createDocumentFragment();
  frag.appendChild(marketBar());

  if (!positions.length) {
    frag.appendChild(box("持股庫存", filteredBlank("目前沒有持股")));
    return frag;
  }

  const missing = positions.filter((p) => p.source !== "sinopac" && p.marketValue === null);

  if (missing.length) {
    frag.appendChild(
      el("div", {
        class: "flash",
        text: `${missing.length} 檔部位缺現價，填入右側欄位才算得出未實現損益（永豐台股由同步自動寫入，美股沒有自動來源）。`,
      })
    );
  }
  frag.appendChild(box("持股庫存", positions.map(positionRow)));
  return frag;
}

const LEDGER_PAGE_SIZE = 10;
const LOT_STATUS_LABEL = { open: "持有中", closed: "已平倉" };

function ledgerRow(tx) {
  // 狀態、來源這類次要資訊放進 row-sub，標題只留三顆 pill，375px 下才不會折成兩行
  const parts = [fmtDate(tx.date)];
  if (tx.status) parts.push(LOT_STATUS_LABEL[tx.status]);
  // lots 是張數，零股一律回報 0，不能顯示成「0 張」讓人以為沒成交；數量以金額為準
  if (tx.lots > 0) parts.push(`${fmtNum(tx.lots, 0)} 張`);
  else if (tx.source === "sinopac") parts.push("零股");
  if (tx.shares !== null) parts.push(`${fmtShares(tx.shares)} 股`);
  if (tx.unitPrice) parts.push(`@ ${fmtNum(tx.unitPrice)}`);
  if (tx.costBasis !== null) parts.push(`成本 ${fmtMoney(tx.costBasis, tx.currency)}`);
  if (tx.fee) parts.push(`費 ${fmtNum(tx.fee, 0)}`);
  if (tx.holdingDays !== null) parts.push(`持有 ${tx.holdingDays} 天`);

  const right =
    tx.pnl === null
      ? [
          el("div", { class: "mono", text: fmtMoney(tx.amount, tx.currency) }),
          el("div", { class: "row-sub mono", text: tx.side === "buy" ? "成本" : "賣出金額" }),
        ]
      : [
          el("div", { class: `mono ${pnlClass(tx.pnl)}`, text: fmtMoney(tx.pnl, tx.currency) }),
          el("div", { class: "row-sub mono", text: "已實現" }),
        ];

  const row = el("div", { class: "box-row" }, [
    el("div", { class: "row-main" }, [
      el("div", { class: "row-title" }, [
        symbolLabel(tx.symbol, tx.market),
        el("span", { class: "label-pill", text: tx.market }),
        el("span", { class: `label-pill ${tx.side}`, text: tx.side === "buy" ? "買" : "賣" }),
        el("span", { class: `label-pill src-${tx.source}`, text: SOURCE_LABEL[tx.source] || tx.source }),
      ]),
      subLine(parts),
    ]),
    el("div", { class: "row-right" }, right),
  ]);

  if (tx.trade) {
    row.style.cursor = "pointer";
    row.addEventListener("click", () => openTradeDetail(tx.trade));
  }
  return row;
}

// 分拆成本分攤：只在分拆時仍持有舊股、或已經確認過時出現。
function spinoffConfirmBox() {
  const def = SPINOFFS["CMCSA-VSNT-2026-01-02"];
  const effective = new Date(def.effective + "T00:00:00Z");
  const before = state.trades.filter((t) => t.market === def.market && t.symbol === def.parent && t.tradeDate < effective);
  const pos = before.length ? computeBook(before, [], { quarantineSpinoff: false }).positions[0] : null;
  const saved = state.corporateActions.find((a) => a.id === def.id);
  // 只存了比例、還沒確認，而分拆前的交易已經不在：沒有東西可核對
  if (!pos && !saved?.confirmed) return null;
  const uid = session.uid;
  const body = el("div", { class: "box-body" });
  const status = el("p", { class: "row-sub", role: "status" });

  if (saved?.confirmed) {
    const a = confirmedSpinoffs([saved])[0];
    const alloc = pos ? spinoffAllocation(a, pos.shares, pos.avgCost) : null;
    body.append(
      el("p", { class: "row-sub", text: `已確認：${def.parent} 保留 ${a.parentBasisPct}% 成本` +
        (alloc ? `（${fmtMoney(alloc.parentCostAfter, "USD", 2)}），${def.child} ${fmtShares(alloc.childShares)} 股分到 ${fmtMoney(alloc.childCost, "USD", 2)}` : "") +
        (a.cashInLieu !== null ? `；零股現金 ${fmtMoney(a.cashInLieu, "USD", 2)}` : "") + "。" }),
      el("button", { class: "btn", text: "取消這次確認", onclick: async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          if (!uid || session.uid !== uid) throw new Error("帳號已變更。");
          await deleteDoc(doc(db, "users", uid, "corporateActions", def.id));
        } catch (err) { status.textContent = err.message; button.disabled = false; }
      } }),
      status,
    );
    return box(`${def.parent} → ${def.child} 分拆（${def.date}）`, [body]);
  }

  const action = { ...def, parentBasisPct: def.suggestedParentBasisPct };
  const preview = spinoffAllocation(action, pos.shares, pos.avgCost);
  const pct = el("input", { id: "spinoff-pct", inputmode: "decimal", placeholder: String(def.suggestedParentBasisPct) });
  const fromBroker = Number(saved?.parentBasisPct) > 0 ? Number(saved.parentBasisPct) : null;
  if (fromBroker) pct.value = String(fromBroker);
  const cash = el("input", { id: "spinoff-cash", inputmode: "decimal", placeholder: "例：15.47" });
  const confirmed = el("input", { type: "checkbox" });
  const previewLine = el("p", { class: "row-sub" });
  const updatePreview = () => {
    const p = Number(pct.value || def.suggestedParentBasisPct);
    if (!(p > 0 && p < 100)) { previewLine.textContent = ""; return; }
    const a = spinoffAllocation({ ...def, parentBasisPct: p }, pos.shares, pos.avgCost);
    previewLine.textContent = `套用後：${def.parent} ${fmtShares(pos.shares)} 股成本 ${fmtMoney(a.parentCostBefore, "USD", 2)} → ${fmtMoney(a.parentCostAfter, "USD", 2)}；` +
      `${def.child} ${fmtShares(a.whole)} 股成本 ${fmtMoney(a.childCost * (a.whole / a.childShares), "USD", 2)}` +
      (a.fraction ? `，另 ${fmtShares(a.fraction)} 股以零股現金賣出` : "") + "。";
  };
  pct.addEventListener("input", updatePreview);
  updatePreview();
  const form = el("form", {}, [
    el("p", { class: "row-sub", text: `分拆生效時你持有 ${fmtShares(pos.shares)} 股 ${def.parent}（成本 ${fmtMoney(preview.parentCostBefore, "USD", 2)}），` +
      `每 25 股配 1 股 ${def.child}，應收到 ${fmtShares(preview.childShares)} 股。` +
      `原本的成本要拆一部分給 ${def.child}，比例確認前 ${def.parent} 不計入持股與損益，所以出現黃色提示。` }),
    el("p", { class: "row-sub", text: `成本比例：Comcast 的 Form 8937 據第三方整理是 ${def.parent} 保留 ${def.suggestedParentBasisPct}%。` +
      `最準的是嘉信網站「持股」頁 ${def.parent} 與 ${def.child} 的成本：${def.parent} 成本 ÷（兩者相加）× 100。` +
      `零股現金是嘉信交易紀錄裡 ${def.child} 的「Cash In Lieu」金額。` }),
    ...(fromBroker ? [el("p", { class: "row-sub", text: `已由嘉信持股檔算出 ${def.parent} 保留 ${fromBroker}%，只差零股現金：` +
      "重新匯入最新的交易紀錄 JSON 會自動帶入並完成確認，也可以直接在下面填。" })] : []),
    el("div", { class: "field" }, [el("label", { for: "spinoff-pct", text: `${def.parent} 保留的成本比例 %` }), pct]),
    el("div", { class: "field" }, [el("label", { for: "spinoff-cash", text: `${def.child} 零股現金 USD（沒有不足一股就留空）` }), cash]),
    previewLine,
    el("label", {}, [confirmed, " 我已對照嘉信顯示的成本"]),
    el("button", { type: "submit", class: "btn btn-primary", text: "確認分拆成本" }),
    status,
  ]);
  form.onsubmit = async (event) => {
    event.preventDefault();
    try {
      const value = validateSpinoffConfirmation(def.id, { parentBasisPct: pct.value || def.suggestedParentBasisPct,
        cashInLieu: cash.value, confirmed: confirmed.checked, needsCash: preview.fraction > 0 });
      if (!uid || session.uid !== uid) throw new Error("帳號已變更。");
      await setDoc(doc(db, "users", uid, "corporateActions", def.id), value);
      status.textContent = "已確認，CMCSA 與 VSNT 會重新計入持股與損益。";
    } catch (err) { status.textContent = err.message; }
  };
  body.appendChild(form);
  return box(`核對 ${def.parent} → ${def.child} 分拆`, [body]);
}

function viewLedger() {
  if (tradeDetail && state.trades.some((t) => t.id === tradeDetail.id)) return tradeDetail.node;
  tradeDetail = null;
  const all = allTransactions().filter(inMarket);
  const years = [...new Set(all.filter(t => t.date).map((t) => t.date.getFullYear()))].sort((a, b) => b - a);
  if (viewOptions.ledgerYear !== "all" && !years.includes(viewOptions.ledgerYear)) {
    viewOptions.ledgerYear = "all";
  }
  const year = viewOptions.ledgerYear;
  const month = viewOptions.ledgerMonth;

  const q = viewOptions.ledgerQuery.trim().toLowerCase();
  const matchesQuery = (t) =>
    !q ||
    t.symbol.toLowerCase().includes(q) ||
    symbolName(t.symbol, t.market).toLowerCase().includes(q);

  const filtered = all.filter(
    (t) =>
      (year === "all" || t.date?.getFullYear() === year) &&
      (month === "all" || (t.date ? t.date.getMonth() + 1 : null) === month) &&
      matchesQuery(t)
  );

  const pageCount = Math.max(1, Math.ceil(filtered.length / LEDGER_PAGE_SIZE));
  if (viewOptions.ledgerPage > pageCount) viewOptions.ledgerPage = pageCount;
  const page = viewOptions.ledgerPage;
  const shown = filtered.slice((page - 1) * LEDGER_PAGE_SIZE, page * LEDGER_PAGE_SIZE);

  const goPage = (n) => {
    viewOptions.ledgerPage = Math.min(pageCount, Math.max(1, n));
    render();
  };

  const pickYear = (ev) => {
    viewOptions.ledgerYear = ev.target.value === "all" ? "all" : Number(ev.target.value);
    viewOptions.ledgerPage = 1;
    render();
  };

  const pickMonth = (ev) => {
    viewOptions.ledgerMonth = ev.target.value === "all" ? "all" : Number(ev.target.value);
    viewOptions.ledgerPage = 1;
    render();
  };

  const yearSelect = el("select", { onchange: pickYear }, [
    el("option", { value: "all", text: "全部年度", ...(year === "all" ? { selected: "" } : {}) }),
    ...years.map((y) =>
      el("option", { value: String(y), text: `${y} 年`, ...(y === year ? { selected: "" } : {}) })
    ),
  ]);

  const monthSelect = el("select", { onchange: pickMonth }, [
    el("option", { value: "all", text: "全部月份", ...(month === "all" ? { selected: "" } : {}) }),
    ...Array.from({ length: 12 }, (_, i) => i + 1).map((m) =>
      el("option", { value: String(m), text: `${m} 月`, ...(m === month ? { selected: "" } : {}) })
    ),
  ]);

  const applySearch = (ev) => {
      if (viewOptions.ledgerQuery === ev.target.value) return;
      viewOptions.ledgerQuery = ev.target.value;
      viewOptions.ledgerPage = 1;
      render();
      // 重繪會換掉節點，把焦點與游標位置放回去，不然打一個字就跳出輸入框
      const next = document.getElementById("ledgerSearch");
      if (next) {
        next.focus();
        next.setSelectionRange(next.value.length, next.value.length);
      }
  };
  const searchInput = el("input", {
    type: "search",
    placeholder: "搜尋代號或名稱，例如 2330、台積電、TSLA",
    value: viewOptions.ledgerQuery,
    // 注音、拼音選字中不能重繪：輸入框一換掉，拼到一半的字就斷了，中文名稱會打不出來
    oninput: (ev) => { if (!ev.isComposing) applySearch(ev); },
    oncompositionend: applySearch,
    id: "ledgerSearch",
  });

  const filters = el("div", { class: "box-body" }, [
    el("div", { class: "field" }, [el("label", { text: "搜尋" }), searchInput]),
    el("div", { class: "field-row" }, [
      el("div", { class: "field slim" }, [el("label", { text: "年度" }), yearSelect]),
      el("div", { class: "field slim" }, [el("label", { text: "月份" }), monthSelect]),
    ]),
    el("div", {
      class: "row-sub",
      text: "永豐的買進來自逐筆進場批次、賣出來自平倉紀錄；手動輸入的交易點一下可編輯備註或刪除。",
    }),
    ...(filtered.length && (q || year !== "all" || month !== "all")
      ? [deleteFilteredPanel(filtered, q)]
      : []),
  ]);

  const pager = el("div", { class: "pager" }, [
    el("button", {
      class: "btn btn-sm",
      text: "← 上一頁",
      ...(page <= 1 ? { disabled: "" } : {}),
      onclick: () => goPage(page - 1),
    }),
    el("span", {
      class: "mono muted",
      text: `第 ${page} / ${pageCount} 頁 · 共 ${filtered.length} 筆`,
    }),
    el("button", {
      class: "btn btn-sm",
      text: "下一頁 →",
      ...(page >= pageCount ? { disabled: "" } : {}),
      onclick: () => goPage(page + 1),
    }),
  ]);

  const addBtn = el("button", {
    class: "btn btn-sm btn-primary",
    text: "新增交易",
    onclick: () => toggleTradeForm(),
  });

  const importBtn = el("button", {
    class: "btn btn-sm",
    text: "匯入嘉信",
    onclick: () => document.getElementById("schwabFile").click(),
  });

  const headerActions = el("div", { style: "display:flex;gap:8px" }, [importBtn, addBtn]);

  const form = el("div", { class: "box-body hidden", id: "tradeForm" }, [buildTradeForm()]);
  // 匯入中 Firestore 監聽會觸發整頁重繪；沿用同一個預覽區塊，進度與錯誤訊息才不會被清掉
  const importPanel = ledgerImportPanel ||= el("div", { class: "box-body hidden", id: "importPanel" });
  const fileInput = el("input", {
    type: "file",
    id: "schwabFile",
    accept: ".json,.csv,application/json,text/csv",
    class: "hidden",
    onchange: (ev) => handleSchwabFile(ev.target.files[0]),
  });

  const body = shown.length
    ? shown.map(ledgerRow)
    : [
        all.length
          ? blankslate("這個期間沒有交易紀錄", "換一個年度或月份試試")
          : filteredBlank("尚無交易紀錄", "永豐同步的買進批次與平倉紀錄，加上手動輸入的交易都會列在這裡"),
      ];

  const frag = document.createDocumentFragment();
  const spinoffBox = spinoffConfirmBox();
  if (spinoffBox) frag.appendChild(spinoffBox);
  frag.appendChild(marketBar());
  frag.appendChild(
    box(
      "交易紀錄",
      [
        fileInput, filters, importPanel, form, ...body,
        ...(filtered.length ? [el("div", { class: "box-body" }, [pager])] : []),
      ],
      headerActions
    )
  );
  return frag;
}

/* ---------- 嘉信持股檔（Positions CSV） ---------- */

// 持股檔匯出時間之前的交易才拿來比：開盤前匯出不含當天交易，收盤後（美東 16:00 起）匯出才含。
function tradesAsOfPositions(positions, trades = state.trades) {
  const late = /^(1[6-9]|2\d):/.test(positions?.asOfTime || "");
  return trades.filter((t) => {
    const day = taipeiDay(t.tradeDate);
    return late ? day <= positions.asOfDate : day < positions.asOfDate;
  });
}

function appUsPositions(trades) {
  return computeBook(trades).positions.filter((p) => p.market === "US")
    .map((p) => ({ symbol: p.symbol, shares: p.shares, totalCost: p.shares * p.avgCost }));
}

// 每個未確認的分拆：能不能由持股檔的舊股成本反推保留比例。
function spinoffPlansFromPositions(positions) {
  const plans = [];
  for (const def of Object.values(SPINOFFS)) {
    const saved = state.corporateActions.find((a) => a.id === def.id);
    if (saved?.confirmed === true) continue;
    const effective = new Date(def.effective + "T00:00:00Z");
    const mine = state.trades.filter((t) => t.market === def.market && t.symbol === def.parent);
    const before = mine.filter((t) => t.tradeDate < effective);
    const pre = before.length ? computeBook(before, [], { quarantineSpinoff: false }).positions[0] || null : null;
    if (!pre) continue;
    const broker = positions.holdings.find((h) => h.symbol === canonicalSymbol(def.market, def.parent));
    const { pct, why } = mine.some((t) => t.tradeDate >= effective)
      ? { pct: null, why: `分拆後還有 ${def.parent} 買賣，無法反推` }
      : basisPctFromBroker(pre, broker);
    const alloc = pct ? spinoffAllocation({ ...def, parentBasisPct: pct }, pre.shares, pre.avgCost) : null;
    const cash = typeof saved?.cashInLieu === "number" ? saved.cashInLieu : null;
    plans.push({ def, pre, broker, pct, why, alloc, needsCash: Boolean(alloc?.fraction), cash });
  }
  return plans;
}

async function saveSpinoffBasis(plan, asOf) {
  const uid = session.uid;
  if (!uid) throw new Error("尚未登入。");
  const ref = doc(db, "users", uid, "corporateActions", plan.def.id);
  const base = { id: plan.def.id, parentBasisPct: plan.pct, parentBasisSource: "schwab-positions", parentBasisAsOf: asOf };
  if (!plan.needsCash || plan.cash !== null) {
    const value = validateSpinoffConfirmation(plan.def.id,
      { parentBasisPct: plan.pct, cashInLieu: plan.cash, confirmed: true, needsCash: plan.needsCash });
    await setDoc(ref, { ...base, ...value, confirmedBy: "schwab-positions" });
    return true;
  }
  await setDoc(ref, { ...base, confirmed: false }, { merge: true });
  return false;
}

async function saveSpinoffCash(spinoffCash) {
  const uid = session.uid;
  if (!uid) throw new Error("尚未登入。");
  const value = validateSpinoffConfirmation(spinoffCash.id, { parentBasisPct: spinoffCash.parentBasisPct,
    cashInLieu: String(spinoffCash.amount), confirmed: true, needsCash: true });
  await setDoc(doc(db, "users", uid, "corporateActions", spinoffCash.id),
    { ...value, cashInLieuSource: "schwab-json", confirmedBy: "schwab-import" }, { merge: true });
}

const POSITION_HINT = {
  qty: "股數不同：多半是持股檔之後才有的交易，或最近的交易還沒匯入；先匯入最新的交易紀錄 JSON",
  missingInApp: "App 沒有這檔：交易紀錄缺漏、代號改名，或手動記成台股",
  missingAtBroker: "嘉信沒有這檔：可能已賣出但賣出紀錄還沒匯入，或這筆不是在嘉信",
};

function positionsDiffList(rows) {
  const diffs = rows.filter((r) => r.status !== "match");
  const matched = rows.length - diffs.length;
  const items = diffs.map((r) => {
    const wrong = state.trades.filter((t) => t.market === "TW" && guessMarket(t.symbol) === "US" &&
      canonicalSymbol("US", t.symbol) === r.symbol);
    const wrongShares = wrong.reduce((sum, t) => sum + (t.side === "sell" ? -t.quantity : t.quantity), 0);
    const cost = (v) => (v === null || v === undefined ? "—" : fmtMoney(v, "USD", 2));
    // 手機寬度下三欄擠在一起會變成一字一行，改成上下排列
    return el("div", { class: "position-diff" }, [
      el("div", { class: "row-title" }, [symbolLabel(r.symbol, "US")]),
      el("div", { class: "position-diff-numbers mono" }, [
        el("span", { text: `股數 嘉信 ${fmtShares(r.brokerShares)}／App ${fmtShares(r.appShares)}` }),
        el("span", { class: "muted", text: `成本 ${cost(r.brokerCost)}／${cost(r.appCost)}` }),
      ]),
      el("div", { class: "row-sub", text: POSITION_HINT[r.status] +
        (wrong.length ? `。另有 ${wrong.length} 筆記成台股的手動交易（淨 ${fmtShares(wrongShares)} 股），可在首頁提示一鍵修正` : "") }),
    ]);
  });
  return el("div", {}, [
    el("p", { class: "row-sub", text: diffs.length
      ? `${diffs.length} 檔有差異，其餘 ${matched} 檔股數一致：`
      : `${matched} 檔股數全部一致。` }),
    ...items,
  ]);
}

function renderPositionsPreview(panel, positions, filename) {
  const rows = compareSchwabPositions(positions, appUsPositions(tradesAsOfPositions(positions)));
  const plans = spinoffPlansFromPositions(positions);
  const status = el("div", { class: "row-sub", style: "margin-top:10px", role: "status" });
  const children = [
    el("div", { class: "row-title", text: `持股檔預覽：${filename}` }),
    el("div", { class: "row-sub", text: `美東 ${positions.asOfDate} ${positions.asOfTime} 匯出 · ${positions.holdings.length} 檔 · ` +
      `現金 ${positions.cash === null ? "—" : fmtMoney(positions.cash, "USD", 2)} · ` +
      `總值 ${positions.total === null ? "—" : fmtMoney(positions.total, "USD", 2)}` }),
    el("p", { class: "row-sub", text: "持股檔只當作對照：不會新增或修改任何交易。儲存後美元現金可改用這裡的金額，對帳中心也會列出差異。帳號號碼不會存下來。" }),
  ];
  if (positions.options.length) {
    children.push(el("p", { class: "row-sub", text: `另有 ${positions.options.length} 筆選擇權，選擇權仍以交易紀錄為準，不列入比對。` }));
  }
  for (const plan of plans) {
    const { def } = plan;
    children.push(el("div", { class: plan.pct ? "row-sub" : "flash", text: plan.pct
      ? `${def.parent} → ${def.child} 分拆：嘉信 ${def.parent} 成本 ${fmtMoney(plan.broker.costBasis, "USD", 2)} ÷ 分拆前 App 成本 ` +
        `${fmtMoney(plan.alloc.parentCostBefore, "USD", 2)} = 保留 ${plan.pct}%，儲存時自動套用。` +
        (plan.needsCash && plan.cash === null
          ? `${def.child} 不足一股（${fmtShares(plan.alloc.fraction)} 股）的零股現金，會在下一次匯入交易紀錄 JSON 時自動帶入並完成確認。`
          : "")
      : `${def.parent} → ${def.child} 分拆無法自動確認：${plan.why}。請到上方「核對分拆」手動填。` }));
  }
  children.push(positionsDiffList(rows));

  const confirmBtn = el("button", { class: "btn btn-primary", text: "儲存持股檔", onclick: async () => {
    confirmBtn.disabled = true;
    buttonState(confirmBtn, "busy", "儲存中");
    const uid = session.uid;
    try {
      if (!uid) throw new Error("尚未登入。");
      await setDoc(doc(db, "users", uid, "brokerPositions", "schwab"), {
        source: "schwab-positions-csv", asOf: positions.asOf, asOfDate: positions.asOfDate, asOfTime: positions.asOfTime,
        accounts: positions.accounts, holdings: positions.holdings, optionRows: positions.options.length,
        cash: positions.cash, total: positions.total, importedAt: new Date().toISOString(),
      });
      const notes = ["已儲存。"];
      for (const plan of plans.filter((x) => x.pct)) {
        if (session.uid !== uid) throw new Error("帳號已變更。");
        notes.push(await saveSpinoffBasis(plan, positions.asOf)
          ? `${plan.def.parent} → ${plan.def.child} 分拆已自動確認。`
          : `${plan.def.parent} 成本比例已存，匯入交易紀錄 JSON 後自動完成分拆確認。`);
      }
      notes.push("下一步：到嘉信「History」匯出最新的交易紀錄 JSON 再匯入一次。若要讓美元現金自動使用持股檔，到「現金流」頁勾選。");
      status.textContent = notes.join("");
      buttonState(confirmBtn, "done", "已儲存");
      toast("嘉信持股檔已儲存", `${positions.asOfDate} · ${positions.holdings.length} 檔持股`);
      setTimeout(() => confirmBtn.remove(), 1600);
    } catch (err) {
      status.textContent = `儲存失敗：${err.message}`;
      toast("持股檔儲存失敗", err.message, "danger");
      buttonState(confirmBtn, null);
      confirmBtn.disabled = false;
    }
  } });
  children.push(el("div", { style: "display:flex;gap:8px;margin-top:12px" }, [
    confirmBtn,
    el("button", { class: "btn", text: "取消", onclick: () => panel.classList.add("hidden") }),
  ]));
  children.push(status);
  panel.replaceChildren(...children);
}

// 對帳中心：最近一次儲存的持股檔與 App 同一時點的美股部位比對
function schwabPositionsBox() {
  const positions = state.schwabPositions;
  if (!positions?.holdings) {
    return box("嘉信持股檔比對", [el("div", { class: "box-body" }, [el("p", { class: "row-sub", text:
      "還沒匯入嘉信持股檔。到「交易紀錄」頁按「匯入嘉信」，選嘉信網站 Accounts → Positions 匯出的 CSV。" })])]);
  }
  const rows = compareSchwabPositions(positions, appUsPositions(tradesAsOfPositions(positions)));
  const age = Math.floor((Date.now() - new Date(positions.asOf)) / DAY_MS);
  return box(`嘉信持股檔比對（美東 ${positions.asOfDate} 匯出）`, [el("div", { class: "box-body" }, [
    el("p", { class: "row-sub", text: "App 只算匯出時間之前的交易，所以之後的買賣不會造成假差異。" +
      (age > SCHWAB_IMPORT_STALE_DAYS ? ` 持股檔已經 ${age} 天，建議重新匯出。` : "") }),
    positionsDiffList(rows),
  ])]);
}

/* ---------- 記錯市場 ---------- */

function wrongMarketGroups() {
  const groups = new Map();
  for (const t of state.trades) {
    const target = guessMarket(t.symbol);
    if (!target || target === t.market) continue;
    const key = t.market + ":" + t.symbol;
    if (!groups.has(key)) groups.set(key, { symbol: t.symbol, market: t.market, target, trades: [] });
    groups.get(key).trades.push(t);
  }
  return [...groups.values()];
}

// 對照嘉信持股檔判斷這幾筆是「漏記成台股」還是「嘉信匯入後又手動記一次」
function wrongMarketHint(group) {
  const positions = state.schwabPositions;
  if (group.target !== "US" || !positions?.holdings) return "";
  const symbol = canonicalSymbol("US", group.symbol);
  const ids = new Set(group.trades.map((t) => t.id));
  const asOf = tradesAsOfPositions(positions);
  const others = appUsPositions(asOf.filter((t) => !ids.has(t.id))).filter((p) => p.symbol === symbol)
    .reduce((sum, p) => sum + p.shares, 0);
  const mine = asOf.filter((t) => ids.has(t.id)).reduce((sum, t) => sum + (t.side === "sell" ? -t.quantity : t.quantity), 0);
  const broker = positions.holdings.find((h) => h.symbol === symbol)?.quantity || 0;
  const near = (a, b) => Math.abs(a - b) < 1e-4;
  if (near(broker, others)) return `嘉信持股（${positions.asOfDate}）${fmtShares(broker)} 股已和 App 美股一致，這幾筆可能重複，建議刪除。`;
  if (near(broker, others + mine)) return `App 美股 ${fmtShares(others)} 股加上這幾筆 ${fmtShares(mine)} 股剛好等於嘉信 ${fmtShares(broker)} 股，建議改成美股。`;
  return `嘉信 ${fmtShares(broker)} 股，App 美股 ${fmtShares(others)} 股、這幾筆 ${fmtShares(mine)} 股都對不上；先匯入最新的交易紀錄 JSON 再判斷。`;
}

function wrongMarketFlash(groups) {
  const flash = el("div", { class: "flash", role: "status" }, [
    el("div", { text: "可能選錯市場的交易：這些部位抓不到現價，只能用成本估值。" }),
  ]);
  const label = (m) => (m === "TW" ? "台股" : "美股");
  for (const g of groups) {
    const manual = g.trades.filter((t) => t.broker === "manual");
    const net = g.trades.reduce((sum, t) => sum + (t.side === "sell" ? -t.quantity : t.quantity), 0);
    const status = el("span", { class: "row-sub", role: "status" });
    const buttons = [];
    if (manual.length) {
      const run = async (button, task) => {
        button.disabled = true;
        try { await task(); } catch (err) { status.textContent = err.message; button.disabled = false; }
      };
      buttons.push(el("button", { class: "btn btn-sm", text: `改成${label(g.target)}`, onclick: (ev) => run(ev.currentTarget, async () => {
        if (!confirm(`把 ${g.symbol} 的 ${manual.length} 筆手動交易改成${label(g.target)}？價格會改以 ${g.target === "US" ? "美元" : "台幣"} 計算，請確認當初填的就是這個幣別的價格。`)) {
          throw new Error("已取消。");
        }
        const uid = session.uid;
        for (const t of manual) {
          if (!uid || session.uid !== uid) throw new Error("帳號已變更。");
          await updateDoc(doc(db, "users", uid, "trades", t.id), { market: g.target, currency: g.target === "US" ? "USD" : "TWD" });
        }
      }) }));
      buttons.push(el("button", { class: "btn btn-sm btn-danger", text: "刪除（重複）", onclick: (ev) => run(ev.currentTarget, async () => {
        if (!confirm(`把 ${g.symbol} 記成${label(g.market)}的 ${manual.length} 筆手動交易移到垃圾桶？可在垃圾桶頁還原。`)) throw new Error("已取消。");
        await moveTradesToTrash(manual.map((t) => t.id));
      }) }));
    }
    const hint = wrongMarketHint(g);
    flash.appendChild(el("div", { style: "margin-top:8px" }, [
      el("div", { text: `${g.symbol}（記成${label(g.market)}，${g.trades.length} 筆，淨 ${fmtShares(net)} 股）` +
        (manual.length < g.trades.length ? "；其中有券商匯入的紀錄，請改券商端資料" : "") }),
      ...(hint ? [el("div", { class: "row-sub", text: hint })] : []),
      el("div", { style: "display:flex;gap:8px;margin-top:4px;flex-wrap:wrap" }, [...buttons, status]),
    ]));
  }
  return flash;
}

let ledgerImportPanel = null;

async function handleSchwabFile(file) {
  const panel = document.getElementById("importPanel");
  if (!file || !panel) return;
  panel.classList.remove("hidden");
  panel.replaceChildren(el("div", { class: "row-sub", text: `讀取 ${file.name}…` }));

  let parsed;
  try {
    // 整份檔案只在瀏覽器裡解析，不會上傳到任何伺服器
    const text = await file.text();
    if (/\.csv$/i.test(file.name) || /^\uFEFF?"?Positions for/i.test(text)) {
      let positions;
      try {
        positions = parseSchwabPositions(text);
      } catch (err) {
        panel.replaceChildren(el("div", { class: "flash", text: `這個 CSV 讀不出來：${err.message}。請確認是嘉信網站「Accounts → Positions」右上角匯出的原始檔。` }));
        return;
      }
      renderPositionsPreview(panel, positions, file.name);
      return;
    }
    const json = JSON.parse(text);
    parsed = parseSchwabExport(json, state.settings.ignoredSymbols || []);
    // 預覽裡按「不計入這檔」後，用更新後的忽略清單重新解析同一份檔案
    parsed.reparse = (ignored) => parseSchwabExport(json, ignored);
  } catch (err) {
    panel.replaceChildren(
      el("div", { class: "flash", text: `這個檔案讀不出來：${err.message}。請確認是從嘉信網站「輸出交易數據」選 JSON 匯出的原始檔。` })
    );
    return;
  }
  renderImportPreview(panel, parsed, file.name);
}

function renderImportPreview(panel, parsed, filename) {
  const buys = parsed.trades.filter((t) => t.side === "buy").length;
  const income = parsed.dividends.filter((d) => d.kind !== "tax");
  const taxes = parsed.dividends.filter((d) => d.kind === "tax");
  const sum = (list) => list.reduce((s, d) => s + d.amount, 0);
  const closed = parsed.options.filter((o) => o.status !== "open");
  const stale = parsed.options.filter((o) => o.staleOpen);

  const rows = [
    ["買賣", `${parsed.trades.length} 筆`, `買 ${buys} · 賣 ${parsed.trades.length - buys}（含股利再投入的買進）`],
    ["股利/利息", `${income.length} 筆`, fmtMoney(sum(income), "USD", 2)],
    ["稅費", `${taxes.length} 筆`, `${fmtMoney(sum(taxes), "USD", 2)}（已從股利淨額扣除）`],
    ["選擇權合約", `${parsed.options.length} 個`, `已結束 ${closed.length} · 權利金 ${fmtMoney(closed.reduce((s, o) => s + o.realizedPnl, 0), "USD", 2)}`],
    ["忽略", `${parsed.ignored} 筆`, Object.entries(parsed.ignoredActions).map(([k, v]) => `${k} ${v}`).join("、")],
  ];

  const table = el("div", {}, rows.map(([label, value, note]) =>
    el("div", { class: "box-row", style: "padding:8px 0" }, [
      el("div", { class: "row-main" }, [
        el("div", { class: "row-title" }, [el("span", { text: label })]),
        el("div", { class: "row-sub", text: note }),
      ]),
      el("div", { class: "row-right mono", text: value }),
    ])
  ));

  const status = el("div", { class: "row-sub", style: "margin-top:10px" });
  const bar = el("div", { class: "progress hidden", role: "progressbar", "aria-label": "匯入進度", "aria-valuemin": "0", "aria-valuemax": "100" }, [el("i")]);
  const setBar = (pct) => {
    bar.classList.remove("hidden");
    bar.firstChild.style.width = pct + "%";
    bar.setAttribute("aria-valuenow", String(Math.round(pct)));
  };

  const confirmBtn = el("button", {
    class: "btn btn-primary",
    text: "確認匯入",
    onclick: async () => {
      confirmBtn.disabled = true;
      buttonState(confirmBtn, "busy", "寫入中");
      setBar(3);
      try {
        const n = await withImportLock(async () => {
          const uid = session.uid;
          const ref = doc(collection(db, "users", uid, "importRuns"));
          const check = () => { if (session.uid !== uid) throw new Error("帳號已變更，已停止匯入。"); };
          return recordImport({
            metadata: { filename, source: "schwab-json", sourceRows: parsed.total, journalVersion: 1,
              anomalyRows: parsed.unclassified.length, skippedRows: parsed.ignored + parsed.skippedBySymbol },
            create: data => { check(); return setDoc(ref, data); },
            update: data => { check(); return updateDoc(ref, data); },
            run: (progress, audit) => importSchwab(parsed, async (done, total) => {
              status.textContent = `寫入中… ${done} / ${total}`;
              setBar(total ? Math.max(3, (done / total) * 100) : 100);
              await progress(done, total);
            }, audit, (writes, progress) => writeJournaledImport(ref, uid, writes, progress)),
          });
        });
        status.textContent = `完成，共寫入 ${n} 筆。重複匯入同一份不會產生重複資料。`;
        if (parsed.keptOptions?.length) {
          status.textContent += `另有 ${parsed.keptOptions.length} 個選擇權合約和 App 既有紀錄不同，保留原紀錄沒有覆寫：` +
            parsed.keptOptions.map((k) => `${k.id}${k.missing ? `（新檔沒有 ${k.missing}）` : ""}`).join("、") + "。";
        }
        if (parsed.spinoffCash) {
          await saveSpinoffCash(parsed.spinoffCash);
          status.textContent += "CMCSA → VSNT 分拆已自動確認。";
        }
        setBar(100);
        bar.classList.add("done");
        buttonState(confirmBtn, "done", "已匯入");
        toast("交易紀錄匯入完成", n ? `寫入 ${n} 筆，重複的資料已自動略過` : "沒有新資料，App 已是最新",
          parsed.keptOptions?.length ? "info" : "ok");
        setTimeout(() => confirmBtn.remove(), 1600);
      } catch (err) {
        status.textContent = `寫入失敗：${err.message}`;
        toast("交易紀錄匯入失敗", err.message, "danger");
        bar.classList.add("hidden");
        buttonState(confirmBtn, null);
        confirmBtn.disabled = false;
      }
    },
  });

  const children = [
    el("div", { class: "row-title", text: `匯入預覽：${filename}` }),
    el("div", { class: "row-sub", text: `${parsed.range.from} ~ ${parsed.range.to}，共 ${parsed.total} 列` }),
    table,
  ];

  if (stale.length) {
    children.push(el("div", {
      class: "flash",
      text: `${stale.length} 個合約已過到期日但匯出檔裡沒有結算紀錄，會標成「無結算紀錄」而不是當成現有部位。`,
    }));
  }
  if (parsed.spinoffCash) {
    children.push(el("p", { class: "row-sub", text:
      `VSNT 零股現金 ${fmtMoney(parsed.spinoffCash.amount, "USD", 2)} 會一起寫入，完成 CMCSA → VSNT 分拆確認` +
      `（CMCSA 保留 ${parsed.spinoffCash.parentBasisPct}% 成本，由嘉信持股檔算出）。` }));
  }
  if (parsed.unclassified.length) {
    confirmBtn.disabled = true;
    children.push(el("div", { class: "flash", text: `${parsed.unclassified.length} 列需要核對，這次匯入已暫停：` }));
    children.push(el("div", { class: "row-sub" },
      parsed.unclassified.slice(0, 10).map((u) =>
        el("div", { text: `${u.date} ${u.action} ${u.symbol} — ${u.why}` }))));
    // 已下市、早已賣光的股票卡在公司行動時，最實際的做法是整檔不計入（之後匯入與抓現價都跳過）
    const skippable = [...new Set(parsed.unclassified.map((u) => u.symbol)
      .filter((sym) => /^[A-Z][A-Z./]{0,9}$/.test(sym) && sym !== "VSNT"))];
    if (skippable.length && parsed.reparse) {
      children.push(el("p", { class: "row-sub", text: "如果是已經下市或早就賣光、不想核對的股票，可以整檔不計入：" +
        "這檔的交易、股利與已實現損益都不會列入 App，之後匯入也會自動跳過，可在設定的忽略清單取消。" }));
      children.push(el("div", { style: "display:flex;gap:8px;flex-wrap:wrap" }, skippable.map((sym) =>
        el("button", { class: "btn btn-sm", text: `不計入 ${sym}`, onclick: async (ev) => {
          if (!confirm(`${sym} 整檔不計入（交易、股利、已實現損益都不列入），之後匯入也會跳過？`)) return;
          ev.currentTarget.disabled = true;
          try {
            const next = [...new Set([...(state.settings.ignoredSymbols || []), sym])];
            await setIgnoredSymbols(next);
            const again = parsed.reparse(next);
            again.reparse = parsed.reparse;
            renderImportPreview(panel, again, filename);
          } catch (err) {
            status.textContent = `更新失敗：${err.message}`;
            ev.currentTarget.disabled = false;
          }
        } }))));
    }
  }

  children.push(el("div", { style: "display:flex;gap:8px;margin-top:12px" }, [
    confirmBtn,
    el("button", { class: "btn", text: "取消", onclick: () => panel.classList.add("hidden") }),
  ]));
  children.push(bar, status);

  panel.replaceChildren(...children);
}

// 搜尋/篩選出一批紀錄後，可以整批刪掉。刪除前先講清楚會動到哪些東西。
function deleteFilteredPanel(filtered) {
  const trades = filtered.filter(t => t.trade && t.trade.id);
  const status = el("div", { class: "row-sub" });
  const btn = el("button", {
    class: "btn btn-sm btn-danger",
    text: "刪除篩選出的 " + trades.length + " 筆交易",
    ...(trades.length ? {} : { disabled: "" }),
    onclick: async () => {
      if (!confirm("只刪除目前篩選出的 " + trades.length + " 筆交易；不刪除股利、選擇權及其他年份。確定繼續？")) return;
      btn.disabled = true;
      try {
        await moveTradesToTrash(trades.map(t => t.trade.id));
        status.textContent = "已移至垃圾桶，可到垃圾桶頁還原。重新匯入原檔也可能重新建立交易。";
      } catch (err) {
        status.textContent = "刪除失敗：" + err.message;
        btn.disabled = false;
      }
    },
  });
  return el("div", { class: "flash", style: "margin-top:12px" }, [
    el("div", { text: "僅刪除手動或嘉信匯入交易。永豐券商批次不在這裡刪除。" }),
    btn, status,
  ]);
}

/* ---------- 設定（開通名單） ---------- */

// 註冊是開放的，所以「誰能用」要另外管。這一頁只有擁有者看得到，
// 判斷在 firestore.rules，前端這層只是把結果畫出來。
function viewSettings() {
  if (!session.owner) {
    return el("div", { class: "blankslate", text: "這一頁只有擁有者能開。" });
  }

  const status = el("div", { class: "row-sub", style: "margin-top:8px" });
  const input = el("input", { type: "email", id: "allowEmail" });

  const addBtn = el("button", {
    class: "btn btn-sm btn-primary",
    text: "加入名單",
    onclick: async () => {
      const email = input.value.trim().toLowerCase();
      if (!email) return;
      addBtn.disabled = true;
      try {
        await setDoc(sharedDoc("allowlist", email), {
          addedAt: new Date().toISOString(),
          addedBy: session.email,
        });
        status.textContent = `已加入 ${email}，她現在可以自己註冊了。`;
        input.value = "";
      } catch (err) {
        status.textContent = `加入失敗：${err.message}`;
      }
      addBtn.disabled = false;
    },
  });

  const rows = state.allowlist.length
    ? state.allowlist.map((entry) =>
        el("div", { class: "row" }, [
          el("div", { class: "row-main" }, [
            el("div", { class: "mono", text: entry.email }),
            el("div", { class: "row-sub", text: entry.addedAt ? `加入於 ${entry.addedAt.slice(0, 10)}` : "" }),
          ]),
          entry.email === session.email
            ? el("span", { class: "row-sub", text: "你自己" })
            : el("button", {
                class: "btn btn-sm btn-danger",
                text: "移除",
                onclick: async () => {
                  if (!confirm(`移除 ${entry.email}？她會立刻無法讀取自己的資料，但資料本身不會被刪除。`)) return;
                  try {
                    await deleteDoc(sharedDoc("allowlist", entry.email));
                    status.textContent = `已移除 ${entry.email}。`;
                  } catch (err) {
                    status.textContent = `移除失敗：${err.message}`;
                  }
                },
              }),
        ])
      )
    : [el("div", { class: "blankslate", text: "名單是空的，只有你自己能用。" })];

  return el("div", {}, [
    el("div", { class: "box" }, [
      el("div", { class: "box-header", text: "開通名單" }),
      el("div", { class: "box-body" }, [
        el("div", { class: "row-sub" }, [
          "任何人都能在登入頁註冊帳號，但只有名單上的 Email 讀寫得到資料，其他人登入後會看到「尚未開通」。",
        ]),
        el("div", { class: "field", style: "margin-top:12px" }, [
          el("label", { text: "Email" }),
          input,
        ]),
        el("div", { style: "margin-top:8px" }, [addBtn]),
        status,
      ]),
    ]),
    el("div", { class: "box", style: "margin-top:12px" }, [
      el("div", { class: "box-header", text: `目前名單（${state.allowlist.length}）` }),
      ...rows,
    ]),
  ]);
}


function toggleTradeForm() {
  const f = document.getElementById("tradeForm");
  if (f) f.classList.toggle("hidden");
}

// 新舊兩套表單共用：檢查、必要時再問一次、寫入。回傳 { ok }、{ error } 或使用者取消時的 {}
async function saveManualTrade(raw) {
  const market = raw.market === "US" ? "US" : "TW";
  const payload = {
    symbol: String(raw.symbol || "").trim().toUpperCase(),
    market,
    side: raw.side === "sell" ? "sell" : "buy",
    quantity: Number(raw.quantity) || 0,
    price: Number(raw.price) || 0,
    fee: Number(raw.fee) || 0,
    tax: Number(raw.tax) || 0,
    currency: market === "US" ? "USD" : "TWD",
    note: String(raw.note || "").trim(),
  };
  const held = allPositions()
    .filter((p) => p.market === market && p.symbol === canonicalSymbol(market, payload.symbol))
    .reduce((sum, p) => sum + (p.shares || 0), 0);
  const { errors, warnings } = checkManualTrade({ ...payload, date: raw.date }, held);
  if (errors.length) return { error: errors.join("；") };
  if (warnings.length && !confirm(warnings.join("\n") + "\n\n確定要儲存嗎？")) return {};
  payload.tradeDate = new Date(raw.date).toISOString();
  await addManualTrade(payload);
  return { ok: true };
}

function buildTradeForm() {
  const today = new Date();
  const inputs = {};
  const field = (label, node) => el("div", { class: "field" }, [el("label", { text: label }), node]);

  inputs.symbol = el("input", { type: "text", placeholder: "2330 / AAPL", required: "" });
  inputs.market = el("select", {}, [
    el("option", { value: "TW", text: "台股 TW" }),
    el("option", { value: "US", text: "美股 US" }),
  ]);
  inputs.side = el("select", {}, [
    el("option", { value: "buy", text: "買進" }),
    el("option", { value: "sell", text: "賣出" }),
  ]);
  inputs.date = el("input", { type: "date", value: fmtDate(today) });
  // 美股有零股（股利再投入常見 0.04 股），不能限制整數；台股整數由 checkManualTrade 檢查
  inputs.quantity = el("input", { type: "number", step: "any", min: "0", inputmode: "decimal", placeholder: "股數" });
  inputs.price = el("input", { type: "number", step: "any", min: "0", inputmode: "decimal", placeholder: "成交價" });
  inputs.fee = el("input", { type: "number", step: "0.01", inputmode: "decimal", placeholder: "0" });
  inputs.tax = el("input", { type: "number", step: "0.01", inputmode: "decimal", placeholder: "0" });
  inputs.note = el("textarea", { rows: "2", placeholder: "進出場理由、心得（選填）" });

  // 代號一輸入就依格式切換市場：預設台股時輸入美股代號（例如 AIPO）最容易選錯
  let marketTouched = false;
  inputs.market.addEventListener("change", () => { marketTouched = true; });
  inputs.symbol.addEventListener("input", () => {
    const guessed = guessMarket(inputs.symbol.value);
    if (guessed && !marketTouched) inputs.market.value = guessed;
  });

  // 小計跟著股數與成交價即時更新，輸入時就能看出有沒有打錯位數
  const subtotalValue = el("b", { text: "—" });
  const subtotal = el("div", { class: "step-sub" }, [el("span", { text: "小計" }), subtotalValue]);
  const updateSubtotal = () => {
    const q = Number(inputs.quantity.value), p = Number(inputs.price.value);
    subtotalValue.textContent = q > 0 && p > 0 ? fmtMoney(q * p, inputs.market.value === "US" ? "USD" : "TWD", 2) : "—";
  };
  const quantityStepper = stepper(inputs.quantity, { onChange: updateSubtotal });
  inputs.price.addEventListener("input", updateSubtotal);
  inputs.market.addEventListener("change", updateSubtotal);

  const submit = el("button", { class: "btn btn-primary", text: "儲存", type: "submit" });
  const message = el("p", { class: "form-error", role: "alert" });

  const form = el(
    "form",
    {
      onsubmit: async (ev) => {
        ev.preventDefault();
        message.textContent = "";
        submit.disabled = true;
        let result;
        try {
          result = await saveManualTrade({ symbol: inputs.symbol.value, market: inputs.market.value, side: inputs.side.value,
            quantity: inputs.quantity.value, price: inputs.price.value, fee: inputs.fee.value, tax: inputs.tax.value,
            note: inputs.note.value, date: inputs.date.value });
        } catch (err) {
          result = { error: "儲存失敗，資料沒有寫入：" + (err.message || err) };
        } finally {
          submit.disabled = false;
        }
        if (!result.ok) { message.textContent = result.error || ""; return; }
        marketTouched = false;
        inputs.symbol.value = "";
        inputs.quantity.value = "";
        inputs.price.value = "";
        inputs.fee.value = "";
        inputs.tax.value = "";
        inputs.note.value = "";
        updateSubtotal();
        toggleTradeForm();
      },
    },
    [
      el("div", { class: "field-row" }, [field("代號", inputs.symbol), field("市場", inputs.market)]),
      el("div", { class: "field-row" }, [field("買賣", inputs.side), field("日期", inputs.date)]),
      field("股數", el("div", {}, [quantityStepper, subtotal])),
      field("成交價", inputs.price),
      el("div", { class: "field-row" }, [field("手續費", inputs.fee), field("交易稅", inputs.tax)]),
      field("備註", inputs.note),
      message,
      submit,
    ]
  );

  return form;
}

// 明細開著時留住同一個節點：背景同步觸發重繪也不會跳回清單、清掉打到一半的備註
let tradeDetail = null; // { id, node }
function closeTradeDetail() {
  tradeDetail = null;
  render();
}

function openTradeDetail(t) {
  const status = el("p", { class: "form-error", role: "alert" });
  const noteInput = el("textarea", { rows: "3", text: t.note, placeholder: "進出場理由、心得" });

  const saveBtn = el("button", {
    class: "btn btn-primary",
    text: "儲存備註",
    onclick: async () => {
      saveBtn.disabled = true;
      status.textContent = "";
      try {
        await saveTradeNote(t.id, noteInput.value.trim());
        closeTradeDetail();
      } catch (err) {
        status.textContent = "備註沒有存成功：" + err.message;
        saveBtn.disabled = false;
      }
    },
  });

  const actions = [saveBtn, el("button", { type: "button", class: "btn", text: "返回", onclick: closeTradeDetail })];

  if (t.broker === "manual") {
    actions.push(
      el("button", {
        class: "btn btn-danger",
        text: "刪除",
        onclick: async (ev) => {
          if (!confirm("刪除這筆手動紀錄？會移到垃圾桶，之後可以還原。")) return;
          const button = ev.currentTarget;
          button.disabled = true;
          try {
            await deleteTrade(t.id);
            closeTradeDetail();
          } catch (err) {
            status.textContent = "沒有刪除成功：" + err.message;
            button.disabled = false;
          }
        },
      })
    );
  }

  tradeDetail = { id: t.id, node:
    box("交易明細", [
      el("div", { class: "box-body" }, [
        el("div", { class: "stat-grid" }, [
          statTile("代號", t.symbol, `${t.market} · ${brokerLabel[t.broker] || t.broker}`),
          statTile("買賣", t.side === "buy" ? "買進" : "賣出", fmtDate(t.tradeDate)),
          statTile("股數", fmtShares(t.quantity), `@ ${fmtNum(t.price)}`),
          statTile("成交金額", fmtMoney(t.quantity * t.price, t.currency), `費用 ${fmtNum(t.fee + t.tax, 0)}`),
        ]),
        el("div", { class: "field" }, [el("label", { text: "備註" }), noteInput]),
        t.broker !== "manual"
          ? el("div", { class: "row-sub", text: "同步來的紀錄只能編輯備註，其他欄位由券商資料為準。" })
          : null,
        status,
        el("div", { style: "display:flex;gap:8px;margin-top:12px" }, actions),
      ]),
    ]),
  };
  render();
  window.scrollTo(0, 0);
}

function realizedRow(l) {
  const parts = [fmtDate(l.sellDate)];
  if (l.quantity !== null) parts.push(`${fmtShares(l.quantity)} 股`);
  parts.push(`成本 ${fmtMoney(l.costBasis, l.currency)}`);
  if (l.proceeds !== null) parts.push(`收 ${fmtMoney(l.proceeds, l.currency)}`);
  else if (l.sellPrice) parts.push(`賣價 ${fmtNum(l.sellPrice)}`);
  if (l.exDividendAmt) parts.push(`配息 ${fmtMoney(l.exDividendAmt, l.currency)}`);

  return el("div", { class: "box-row" }, [
    el("div", { class: "row-main" }, [
      el("div", { class: "row-title" }, [
        symbolLabel(l.symbol, l.market),
        el("span", { class: "label-pill", text: l.market }),
        el("span", { class: `label-pill src-${l.source}`, text: SOURCE_LABEL[l.source] || l.source }),
      ]),
      subLine(parts),
    ]),
    el("div", { class: "row-right" }, [
      el("div", { class: `mono ${pnlClass(l.pnl)}`, text: fmtMoney(l.pnl, l.currency) }),
      el("div", {
        class: "row-sub mono",
        text: l.holdingDays === null ? "持有天數不明" : `持有 ${l.holdingDays} 天`,
      }),
    ]),
  ]);
}

function viewRealized() {
  const lots = allRealized().filter(inMarket);
  const frag = document.createDocumentFragment();
  frag.appendChild(marketBar());

  if (!lots.length) {
    frag.appendChild(box("已實現損益", filteredBlank("尚無平倉紀錄")));
    return frag;
  }

  const total = sumByCurrency(lots, (l) => l.pnl);
  frag.appendChild(
    el("div", { class: "stat-grid" }, [
      statTile("累計已實現", fmtMultiLines(total), `${lots.length} 筆`, pnlClass(total[dominantCurrency(total)] || 0)),
    ])
  );

  frag.appendChild(box("已實現損益（已扣手續費與稅）", lots.map(realizedRow)));
  return frag;
}

function bucketKey(date, bucket) {
  const y = date.getFullYear();
  if (bucket === "year") return { key: `${y}`, label: `${y}` };
  if (bucket === "month") {
    const m = String(date.getMonth() + 1).padStart(2, "0");
    return { key: `${y}-${m}`, label: `${y % 100}/${m}` };
  }
  if (bucket === "week") {
    const d = new Date(date);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return { key: fmtDate(d), label: `${d.getMonth() + 1}/${d.getDate()}` };
  }
  return { key: fmtDate(date), label: `${date.getMonth() + 1}/${date.getDate()}` };
}

function viewChart() {
  const lots = allRealized().filter(inMarket);
  // 預設選資料筆數最多的幣別，否則可能一進來就落在只有一筆的幣別而畫不出線。
  const counts = {};
  for (const l of lots) counts[l.currency] = (counts[l.currency] || 0) + 1;
  const currencies = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
  if (!viewOptions.chartCurrency || !currencies.includes(viewOptions.chartCurrency)) {
    viewOptions.chartCurrency = currencies[0] || "TWD";
  }
  const currency = viewOptions.chartCurrency;
  const bucket = viewOptions.chartBucket;

  const relevant = lots.filter((l) => l.currency === currency);
  const buckets = new Map();
  for (const l of relevant) {
    const { key, label } = bucketKey(l.sellDate, bucket);
    if (!buckets.has(key)) buckets.set(key, { key, label, sum: 0 });
    buckets.get(key).sum += l.pnl;
  }

  const ordered = [...buckets.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
  let running = 0;
  const points = ordered.map((b) => {
    running += b.sum;
    return { key: b.key, label: b.label, period: b.sum, value: running };
  });

  const controls = el("div", { style: "display:flex;gap:8px;flex-wrap:wrap" }, [
    segmented(
      [
        ["day", "日"],
        ["week", "週"],
        ["month", "月"],
        ["year", "年"],
      ],
      bucket,
      (v) => {
        viewOptions.chartBucket = v;
        render();
      }
    ),
    currencies.length > 1
      ? segmented(
          currencies.map((c) => [c, c]),
          currency,
          (v) => {
            viewOptions.chartCurrency = v;
            render();
          }
        )
      : null,
  ]);

  const body = pnlView(points, { currency, formatMoney: fmtMoney, formatNumber: fmtNum });

  const frag = document.createDocumentFragment();
  frag.appendChild(marketBar());
  frag.appendChild(el("div", { class: "box" }, [el("div", { class: "box-body" }, [controls])]));
  frag.appendChild(box("損益走勢", body));
  return frag;
}

function viewExposure() {
  const frag = document.createDocumentFragment();
  frag.appendChild(marketBar());

  const positions = allPositions().filter(inMarket);
  if (!positions.length) {
    frag.appendChild(box("持股曝險", filteredBlank("目前沒有持股")));
    return frag;
  }

  const exposureValue = (p) => p.marketValue ?? p.totalCost;
  const byCurrencyTotal = {};
  for (const p of positions) {
    byCurrencyTotal[p.currency] = (byCurrencyTotal[p.currency] || 0) + exposureValue(p);
  }
  const currencies = Object.keys(byCurrencyTotal).sort(
    (a, b) => byCurrencyTotal[b] - byCurrencyTotal[a]
  );

  // 有匯率才能把不同幣別畫進同一個圓餅；沒有匯率時比例會失真，維持一次只看一種幣別。
  const merged = currencies.length > 1 && sumTwd(byCurrencyTotal) !== null;
  if (!merged && !currencies.includes(viewOptions.exposureCurrency)) {
    viewOptions.exposureCurrency = currencies[0];
  }
  const currency = merged ? "TWD" : viewOptions.exposureCurrency;

  const mode = viewOptions.exposureMode;
  const totals = new Map();
  for (const p of positions) {
    if (!merged && p.currency !== currency) continue;
    const value = merged ? toTwd(exposureValue(p), p.currency) : exposureValue(p);
    const name = mode === "sector" ? sectorOf(p.symbol, p.market) : p.symbol;
    totals.set(name, (totals.get(name) || 0) + value);
  }

  const slices = [...totals.entries()]
    .map(([name, value]) => {
      const p = positions.find(p => p.symbol === name);
      const company = mode === "symbol" && p ? symbolName(name, p.market) : "";
      return { name, value, label: company ? company + " " + name : name };
    })
    .sort((a, b) => b.value - a.value);

  const controls = segmented(
    [
      ["symbol", "個股"],
      ["sector", "產業"],
    ],
    mode,
    (v) => {
      viewOptions.exposureMode = v;
      render();
    }
  );

  if (!merged && currencies.length > 1) {
    frag.appendChild(
      el("div", { class: "box" }, [
        el("div", { class: "box-body" }, [
          segmented(
            currencies.map((c) => [c, c]),
            currency,
            (v) => {
              viewOptions.exposureCurrency = v;
              render();
            }
          ),
          el("div", {
            class: "row-sub",
            style: "margin-top:8px",
            text: "缺少 USD/TWD 匯率，無法把不同幣別放進同一個圓餅，先分幣別檢視。",
          }),
        ]),
      ])
    );
  }

  const sourceNote =
    "沿用原本估值：券商市值／手動現價，缺價以成本替代，並非全部即時市值。此圖僅涵蓋持股，不含現金或選擇權；產業依內建分類，ETF 未穿透成分股。顏色只區分類別，不代表漲跌或風險高低。";
  const scopeNote = merged
    ? `已把美股按 1 USD = ${fmtMoney(usdTwdRate(), "TWD", 3)} 換算成台幣後合併計算。`
    : `以 ${currency} 計價的部位。`;

  frag.appendChild(
    box("持股曝險比例", [
      exposureView(slices, { currency, mode, formatMoney: fmtMoney, formatNumber: fmtNum, colors: DONUT_COLORS }),
      el("div", {
        class: "box-body",
        style: "border-top:1px solid var(--border-muted)",
      }, [
        el("div", { class: "row-sub", text: `${scopeNote}${sourceNote}` }),
      ]),
    ], controls)
  );
  frag.append(...exposureExtras(positions, exposureValue));
  return frag;
}

// 曝險頁下方：槓桿 ETF 換算後的標的曝險、再平衡目標偏離。都以新台幣計，換算不了就不顯示。
function exposureExtras(positions, exposureValue) {
  const merged = new Map();
  for (const p of positions) {
    const v = toTwd(exposureValue(p), p.currency);
    if (v === null) return [];
    const key = symbolKey(p.market, p.symbol);
    const name = symbolName(p.symbol, p.market);
    const row = merged.get(key) || { key, symbol: p.symbol, market: p.market, currency: p.currency, valueTwd: 0,
      assetClass: isEtf(p.symbol, p.market) || /ETF\b/i.test(name) ? "ETF" : "個股" };
    row.valueTwd += v;
    merged.set(key, row);
  }
  const rows = [...merged.values()];
  const total = rows.reduce((s, r) => s + r.valueTwd, 0);
  if (!total) return [];
  const out = [];

  const lev = leveragedExposure(rows, total);
  if (lev.length) {
    out.push(box("槓桿 ETF 換算後的標的曝險", [
      ...lev.map((g) => el("div", { class: "box-row" }, [
        el("div", { class: "row-main" }, [
          el("div", { class: "row-title" }, [symbolLabel(g.underlying, g.market)]),
          el("div", { class: "row-sub", text: `直接持有 ${fmtMoney(g.directTwd, "TWD")}（${fmtNum(g.directPct, 1)}%）＋ ` +
            g.sources.map((s) => `${s.symbol} ${fmtMoney(s.valueTwd, "TWD")} × ${s.factor}`).join("、") }),
        ]),
        el("div", { class: "row-right" }, [
          el("div", { class: "mono", text: fmtMoney(g.effectiveTwd, "TWD") }),
          el("div", { class: "row-sub", text: `相當於持股 ${fmtNum(g.effectivePct, 1)}%` }),
        ]),
      ])),
      el("div", { class: "box-body" }, [el("p", { class: "row-sub", text:
        "名目曝險 = 槓桿 ETF 市值 × 倍數，只代表當天漲跌的敏感度；每日重設的槓桿 ETF 長期報酬不等於標的報酬 × 倍數，盤整時會耗損。" })]),
    ]));
  }

  if (viewOptions.market === "all") {
    const groups = { currency: {}, assetClass: {}, symbol: {} };
    for (const r of rows) {
      groups.currency[r.currency] = (groups.currency[r.currency] || 0) + r.valueTwd;
      groups.assetClass[r.assetClass] = (groups.assetClass[r.assetClass] || 0) + r.valueTwd;
      groups.symbol[r.key] = r.valueTwd;
    }
    out.push(targetsBox(groups, total));
  }
  return out;
}

function targetsBox(groups, total) {
  const t = state.targets;
  const devs = targetDeviations(t, groups, total);
  const children = [];
  if (t) {
    if (!devs.some((d) => d.status !== "ok")) {
      children.push(el("div", { class: "box-body" }, [el("p", { class: "row-sub", text: `目前配置都在容許偏離 ±${t.tolerancePct}% 內。` })]));
    }
    for (const d of devs) {
      const label = d.dimension === "symbol" ? `單檔上限 · ${d.key.split(":")[1]}` : `${TARGET_LABELS[d.dimension]} · ${d.key}`;
      const action = d.status === "ok" ? "在容許範圍內" : d.diffTwd > 0 ? `超配，約需減碼 ${fmtMoney(d.diffTwd, "TWD")}` : `低配，約需加碼 ${fmtMoney(-d.diffTwd, "TWD")}`;
      children.push(el("div", { class: "box-row" }, [
        el("div", { class: "row-main" }, [el("div", { class: "row-title", text: label }), el("div", { class: "row-sub", text: action })]),
        el("div", { class: "row-right" }, [
          el("div", { class: "mono", text: `${d.status === "ok" ? "" : d.diffPct > 0 ? "▲ " : "▼ "}${fmtNum(d.actualPct, 1)}%` }),
          el("div", { class: "row-sub", text: `目標 ${fmtNum(d.targetPct, 1)}%` }),
        ]),
      ]));
    }
  }
  const form = el("form", { class: "box-body" });
  const fields = {};
  for (const [dim, keys] of Object.entries(TARGET_GROUPS)) {
    for (const key of keys) {
      const id = `target-${dim}-${key}`;
      fields[`${dim}.${key}`] = el("input", { id, inputmode: "decimal", value: t?.[dim]?.[key] ?? "" });
      form.appendChild(el("div", { class: "field" }, [el("label", { for: id, text: `${TARGET_LABELS[dim]} ${key} 目標 %` }), fields[`${dim}.${key}`]]));
    }
  }
  for (const [key, label] of [["maxSymbolPct", "單檔上限 %（選填）"], ["tolerancePct", "容許偏離 ±%（預設 5）"]]) {
    fields[key] = el("input", { id: "target-" + key, inputmode: "decimal", value: t?.[key] ?? "" });
    form.appendChild(el("div", { class: "field" }, [el("label", { for: "target-" + key, text: label }), fields[key]]));
  }
  const status = el("p", { class: "row-sub", role: "status" });
  const button = el("button", { type: "submit", class: "btn", text: "儲存配置目標" });
  const uid = session.uid;
  form.onsubmit = async (event) => {
    event.preventDefault(); button.disabled = true;
    try {
      const input = { maxSymbolPct: fields.maxSymbolPct.value, tolerancePct: fields.tolerancePct.value };
      for (const [dim, keys] of Object.entries(TARGET_GROUPS)) input[dim] = Object.fromEntries(keys.map((k) => [k, fields[`${dim}.${k}`].value]));
      const value = validateTargets(input);
      if (!uid || session.uid !== uid) throw new Error("帳號已變更。");
      await setDoc(doc(db, "users", uid, "settings", "targets"), value);
      status.textContent = "已儲存。";
    } catch (err) { status.textContent = err.message; }
    finally { button.disabled = false; }
  };
  form.append(el("p", { class: "row-sub", text: "比例以持股市值為分母（不含現金、選擇權）。每組留空代表不設目標；Claude 每週配置建議也會讀這份目標。" }), button, status);
  children.push(form);
  return box("配置目標與偏離", children);
}

function viewStats() {
  const lots = allRealized().filter(inMarket);
  const frag = document.createDocumentFragment();
  frag.appendChild(marketBar());

  if (!lots.length) {
    frag.appendChild(box("交易統計", filteredBlank("尚無平倉紀錄", "統計需要至少一筆已實現損益")));
    return frag;
  }

  const wins = lots.filter((l) => l.pnl > 0);
  const losses = lots.filter((l) => l.pnl < 0);
  const winRate = (wins.length / lots.length) * 100;
  const avgWin = wins.length ? wins.reduce((s, l) => s + l.pnl, 0) / wins.length : 0;
  const avgLoss = losses.length ? Math.abs(losses.reduce((s, l) => s + l.pnl, 0) / losses.length) : 0;
  const ratio = avgLoss ? avgWin / avgLoss : null;
  // 只採計真的有持有天數的紀錄，算不出來的不列入分母，也不補估計值
  const withDays = lots.filter((l) => l.holdingDays !== null);
  const missingDays = lots.length - withDays.length;
  const avgDays = withDays.length ? withDays.reduce((s, l) => s + l.holdingDays, 0) / withDays.length : null;
  const currency = dominantCurrency(sumByCurrency(lots, (l) => l.pnl));

  frag.appendChild(
    el("div", { class: "stat-grid" }, [
      statTile("勝率", `${fmtNum(winRate, 1)}%`, `${wins.length} 勝 / ${losses.length} 敗`),
      statTile("盈虧比", ratio === null ? "—" : fmtNum(ratio, 2), "平均獲利 ÷ 平均虧損"),
      statTile(
        "平均持有天數",
        avgDays === null ? "—" : fmtNum(avgDays, 1),
        avgDays === null
          ? `${lots.length} 筆都沒有持有天數`
          : `以 ${withDays.length}/${lots.length} 筆計算${missingDays ? `，${missingDays} 筆無天數未計入` : ""}`
      ),
      statTile("平均獲利", fmtMoney(avgWin, currency), null, "gain"),
      statTile("平均虧損", fmtMoney(-avgLoss, currency), null, "loss"),
      statTile("總平倉筆數", String(lots.length)),
    ])
  );

  // 同一代號在台美股都可能出現，幣別不同不能相加，所以用 market:symbol 當 key
  const bySymbol = new Map();
  for (const l of lots) {
    const key = `${l.market}:${l.symbol}`;
    if (!bySymbol.has(key)) {
      bySymbol.set(key, { symbol: l.symbol, market: l.market, currency: l.currency, pnl: 0, n: 0, w: 0 });
    }
    const s = bySymbol.get(key);
    s.pnl += l.pnl;
    s.n++;
    if (l.pnl > 0) s.w++;
  }
  const rows = [...bySymbol.values()]
    .sort((a, b) => b.pnl - a.pnl)
    .map((s) =>
      el("div", { class: "box-row" }, [
        el("div", { class: "row-main" }, [
          el("div", { class: "row-title" }, [
            symbolLabel(s.symbol, s.market),
            el("span", { class: "label-pill", text: s.market }),
          ]),
          el("div", { class: "row-sub", text: `${s.n} 筆 · 勝率 ${fmtNum((s.w / s.n) * 100, 0)}%` }),
        ]),
        el("div", { class: `row-right mono ${pnlClass(s.pnl)}`, text: fmtMoney(s.pnl, s.currency) }),
      ])
    );

  frag.appendChild(box("個股績效", rows));
  return frag;
}

function viewDividends() {
  const brokerTotals = brokerDividendTotals().filter(inMarket);
  const dividends = state.dividends.filter(inMarket);
  const frag = document.createDocumentFragment();
  frag.appendChild(marketBar());

  if (!dividends.length && !brokerTotals.length) {
    frag.appendChild(box("股利紀錄", filteredBlank("尚無股利紀錄", "同步腳本寫入後會顯示在這裡")));
    return frag;
  }

  const byYear = new Map();
  for (const d of dividends) {
    const y = d.payDate.getFullYear();
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y).push(d);
  }

  const total = sumByCurrency(dividends, (d) => d.amount);
  const brokerTotal = sumByCurrency(brokerTotals, (s) => s.amount);
  frag.appendChild(
    el("div", { class: "stat-grid" }, [
      statTile("手動紀錄股利", fmtMultiLines(total), `${dividends.length} 筆`),
      brokerTotals.length
        ? statTile("永豐累計配息", fmtMultiLines(brokerTotal), `${brokerTotals.length} 檔 · 無發放日期 · 已含在永豐損益裡`)
        : null,
    ].filter(Boolean))
  );

  if (brokerTotals.length) {
    frag.appendChild(
      box(
        "永豐配息（累計金額）",
        [
          el("div", { class: "box-body" }, [
            el("div", {
              class: "row-sub",
              text: "永豐沒有股利查詢 API，這裡是庫存與平倉紀錄裡的累計配息金額，沒有個別發放日期，也無法拆成單筆。",
            }),
          ]),
          ...brokerTotals.map((s) => {
            const parts = [];
            if (s.holding) parts.push(`持有中 ${fmtMoney(s.holding, s.currency)}`);
            if (s.closed) parts.push(`已平倉 ${fmtMoney(s.closed, s.currency)}`);
            return el("div", { class: "box-row" }, [
              el("div", { class: "row-main" }, [
                el("div", { class: "row-title" }, [
                  symbolLabel(s.symbol, s.market),
                  el("span", { class: "label-pill", text: s.market }),
                  el("span", { class: "label-pill src-sinopac", text: "永豐" }),
                ]),
                subLine(parts),
              ]),
              el("div", { class: "row-right mono gain", text: fmtMoney(s.amount, s.currency, 0) }),
            ]);
          }),
        ],
        el("span", { class: "mono muted", text: fmtMulti(brokerTotal) })
      )
    );
  }

  for (const [year, list] of [...byYear.entries()].sort((a, b) => b[0] - a[0])) {
    const yearTotal = sumByCurrency(list, (d) => d.amount);
    frag.appendChild(
      box(
        `${year} 年（有發放日期）`,
        list.map((d) =>
          el("div", { class: "box-row" }, [
            el("div", { class: "row-main" }, [
              el("div", { class: "row-title" }, [
                symbolLabel(d.symbol, d.market),
                el("span", { class: "label-pill", text: d.market }),
              ]),
              el("div", {
                class: "row-sub",
                text: `${fmtDate(d.payDate)}${d.shares ? ` · ${fmtNum(d.shares, 0)} 股` : ""}`,
              }),
            ]),
            el("div", { class: "row-right mono gain", text: fmtMoney(d.amount, d.currency, 0) }),
          ])
        ),
        el("span", { class: "mono muted", text: fmtMulti(yearTotal) })
      )
    );
  }
  return frag;
}

function viewReminders() {
  const now = Date.now();
  const upcoming = upcomingEvents();
  if (!upcoming.length)
    return box("提醒", blankslate("近期沒有除權息或財報日", "只列出你目前持有的股票，每個交易日更新"));

  const groups = { week: [], month: [], later: [] };
  for (const e of upcoming) {
    const days = (e.eventDate.getTime() - now) / DAY_MS;
    if (days <= 7) groups.week.push(e);
    else if (days <= 30) groups.month.push(e);
    else groups.later.push(e);
  }

  const frag = document.createDocumentFragment();
  const titles = { week: "7 天內", month: "30 天內", later: "更晚" };
  for (const k of ["week", "month", "later"]) {
    if (groups[k].length) frag.appendChild(box(titles[k], groups[k].map(eventRow)));
  }
  return frag;
}

function csvEscape(v) {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildReportCsv(year) {
  const lots = allRealized();
  const yearLots = lots.filter((l) => l.sellDate.getFullYear() === year);
  const yearDividends = state.dividends.filter((d) => d.payDate.getFullYear() === year);

  const lines = [];
  lines.push(`已實現損益 ${year}`);
  lines.push(
    [
      "平倉日期",
      "來源",
      "代號",
      "市場",
      "幣別",
      "股數",
      "成本",
      "賣出收入",
      "賣出均價",
      "已實現損益",
      "持有天數",
      "期間配息",
    ].join(",")
  );
  for (const l of yearLots) {
    lines.push(
      [
        fmtDate(l.sellDate),
        SOURCE_LABEL[l.source] || l.source,
        l.symbol,
        l.market,
        l.currency,
        l.quantity ?? "",
        l.costBasis.toFixed(2),
        l.proceeds === null ? "" : l.proceeds.toFixed(2),
        l.sellPrice === null ? "" : l.sellPrice.toFixed(4),
        l.pnl.toFixed(2),
        l.holdingDays ?? "",
        l.exDividendAmt ? l.exDividendAmt.toFixed(2) : "",
      ]
        .map(csvEscape)
        .join(",")
    );
  }

  const realizedTotal = sumByCurrency(yearLots, (l) => l.pnl);
  lines.push("");
  for (const [c, v] of Object.entries(realizedTotal)) lines.push(`已實現損益合計 (${c}),${v.toFixed(2)}`);

  lines.push("");
  lines.push(`股利 ${year}`);
  lines.push(["發放日", "代號", "市場", "幣別", "金額"].join(","));
  for (const d of yearDividends) {
    lines.push([fmtDate(d.payDate), d.symbol, d.market, d.currency, d.amount.toFixed(2)].map(csvEscape).join(","));
  }
  const divTotal = sumByCurrency(yearDividends, (d) => d.amount);
  lines.push("");
  for (const [c, v] of Object.entries(divTotal)) lines.push(`股利合計 (${c}),${v.toFixed(2)}`);

  if (brokerDividendTotals().length) {
    lines.push("");
    lines.push("永豐配息只有累計金額、沒有發放日期，無法歸屬年度，未列入本表");
  }

  lines.push("", "選擇權已實現損益（USD）", "合約,平倉日期,已實現損益");
  for (const o of state.options) {
    if (o.events?.length) {
      // Replay each event prefix to measure realized P&L at each closing event.
      let prior = 0;
      for (let i = 0; i < o.events.length; i++) {
        const parsed = parseSchwabExport({ BrokerageTransactions: o.events.slice(0, i + 1) });
        const value = parsed.options.reduce((sum, c) => sum + (c.realizedPnl || 0), 0);
        const day = parseSchwabDate(o.events[i].Date);
        if (day?.startsWith(String(year) + "-") && SCHWAB_ACTIONS.optionClose.has(o.events[i].Action)) {
          lines.push([o.underlying, day, (value - prior).toFixed(2)].map(csvEscape).join(","));
        }
        prior = value;
      }
    } else if (o.closeDate?.startsWith(String(year) + "-")) {
      lines.push([o.underlying, o.closeDate, "待重新匯入核對"].map(csvEscape).join(","));
    }
  }
  return lines.join("\n");
}

function viewReport() {
  const lots = allRealized();
  const years = [
    ...new Set([
      ...lots.map((l) => l.sellDate.getFullYear()),
      ...state.dividends.map((d) => d.payDate.getFullYear()),
      new Date().getFullYear(),
    ]),
  ].sort((a, b) => b - a);

  if (!viewOptions.reportYear || !years.includes(viewOptions.reportYear)) {
    viewOptions.reportYear = years[0];
  }
  const year = viewOptions.reportYear;

  const select = el(
    "select",
    {
      onchange: (ev) => {
        viewOptions.reportYear = Number(ev.target.value);
        render();
      },
    },
    years.map((y) => el("option", { value: String(y), text: `${y} 年`, ...(y === year ? { selected: "" } : {}) }))
  );

  const csv = buildReportCsv(year);
  const filename = `stock-journal-${year}.csv`;
  const status = el("div", { class: "row-sub", style: "margin-top:8px" });

  const shareBtn = el("button", {
    class: "btn btn-primary",
    text: "匯出 CSV",
    onclick: async () => {
      // 在 iOS 主畫面模式下 <a download> 通常無效，優先用 Web Share
      const file = new File([`﻿${csv}`], filename, { type: "text/csv" });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: filename });
          return;
        } catch (err) {
          if (err.name === "AbortError") return;
        }
      }
      const url = URL.createObjectURL(new Blob([`﻿${csv}`], { type: "text/csv" }));
      const a = el("a", { href: url, download: filename });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      status.textContent = "若沒有跳出下載，請用下方的複製功能。";
    },
  });

  const copyBtn = el("button", {
    class: "btn",
    text: "複製內容",
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(csv);
        status.textContent = "已複製到剪貼簿。";
      } catch {
        status.textContent = "複製失敗，請手動選取下方文字。";
      }
    },
  });

  const yearLots = lots.filter((l) => l.sellDate.getFullYear() === year);
  const realizedTotal = sumByCurrency(yearLots, (l) => l.pnl);
  const divTotal = sumByCurrency(
    state.dividends.filter((d) => d.payDate.getFullYear() === year),
    (d) => d.amount
  );

  const frag = document.createDocumentFragment();
  frag.appendChild(
    el("div", { class: "stat-grid" }, [
      statTile(
        `${year} 已實現損益`,
        fmtMultiLines(realizedTotal),
        `${yearLots.length} 筆平倉`,
        pnlClass(realizedTotal[dominantCurrency(realizedTotal)] || 0)
      ),
      statTile(`${year} 股利`, fmtMultiLines(divTotal)),
    ])
  );

  frag.appendChild(
    box("年度報表", [
      el("div", { class: "box-body" }, [
        el("div", { class: "field" }, [el("label", { text: "年度" }), select]),
        el("div", { style: "display:flex;gap:8px" }, [shareBtn, copyBtn]),
        status,
      ]),
      el("div", { class: "box-body", style: "border-top:1px solid var(--border-muted)" }, [
        el("textarea", { rows: "10", readonly: "", class: "mono", style: "font-size:12px", text: csv }),
      ]),
    ])
  );
  return frag;
}

/* ---------- router ---------- */

const OPTION_STATUS_LABEL = { open: "未平倉", expired: "到期作廢", assigned: "被指派", closed: "已平倉" };

function optionRow(o) {
  const days = o.expiry
    ? Math.ceil((new Date(`${o.expiry}T00:00:00`).getTime() - Date.now()) / DAY_MS)
    : null;
  const parts = [
    `${o.side === "short" ? "賣出" : "買進"} ${fmtNum(o.contracts, 0)} 口`,
    `履約 ${fmtNum(o.strike)}`,
    `到期 ${o.expiry}`,
  ];
  if (o.adjustment) parts.push("調整合約 " + o.adjustment.symbol + "（每口 100 股＋US$57.94）");
  if (o.openDate) parts.push(`開倉 ${o.openDate}`);
  if (o.closeDate) parts.push(`${OPTION_STATUS_LABEL[o.status]} ${o.closeDate}`);
  if (o.status === "open" && !o.staleOpen && days !== null) parts.push(`剩 ${days} 天`);

  return el("div", { class: "box-row" }, [
    el("div", { class: "row-main" }, [
      el("div", { class: "row-head" }, [
        el("div", { class: "row-title" }, [
          symbolLabel(o.underlying, o.market),
          el("span", { class: `label-pill ${o.kind === "P" ? "sell" : "buy"}`, text: o.kind === "P" ? "賣權" : "買權" }),
          o.staleOpen ? el("span", { class: "label-pill", text: "無結算紀錄" }) : null,
        ]),
        el("div", { class: "row-head-right" }, [
          el("div", {
            class: `mono ${o.realizedPnl === null ? "muted" : pnlClass(o.realizedPnl)}`,
            text: o.realizedPnl === null ? fmtMoney(o.premium, o.currency, 2) : fmtMoney(o.realizedPnl, o.currency, 2),
          }),
          el("div", { class: "row-sub", text: o.realizedPnl === null ? "權利金（未結算）" : OPTION_STATUS_LABEL[o.status] }),
        ]),
      ]),
      subLine(parts),
    ]),
  ]);
}

function viewOptionsScreen() {
  // 選擇權都是美股，台股視角下不該出現
  const all = viewOptions.market === "TW" ? [] : state.options;
  const frag = document.createDocumentFragment();
  frag.appendChild(marketBar());

  if (!all.length) {
    frag.appendChild(box("選擇權", filteredBlank("尚無選擇權紀錄", "從交易紀錄頁匯入嘉信的交易數據後會出現在這裡")));
    return frag;
  }

  const open = all.filter((o) => o.status === "open" && !o.staleOpen);
  const stale = all.filter((o) => o.staleOpen);
  const closed = all.filter((o) => o.status !== "open");
  const premium = all.reduce((s, o) => s + (o.realizedPnl || 0), 0);
  const wins = closed.filter((o) => (o.realizedPnl || 0) > 0).length;

  frag.appendChild(
    el("div", { class: "stat-grid" }, [
      statTile("已結算權利金", fmtMoney(premium, "USD", 2), `${closed.length} 個合約`, pnlClass(premium)),
      statTile("未平倉", String(open.length), open.length ? "見下方到期日" : "目前沒有"),
      statTile("已結算合約勝率", closed.length ? `${fmtNum((wins / closed.length) * 100, 0)}%` : "—", "已結算合約中獲利的比例"),
    ])
  );

  if (open.length) frag.appendChild(box("未平倉合約", open.map(optionRow)));
  if (state.optionMarksError) frag.appendChild(el("p", { class: "flash", text: state.optionMarksError }));
  for (const o of open) frag.appendChild(optionMarkForm(o));
  if (closed.length) frag.appendChild(box("已結算", closed.map(optionRow)));
  if (stale.length) {
    frag.appendChild(
      box("無結算紀錄", [
        el("div", { class: "box-body" }, [
          el("div", {
            class: "row-sub",
            text: "這些合約已過到期日，但匯出檔裡找不到結算紀錄（通常是匯出區間沒涵蓋到）。沒有把它們當成現有部位，權利金也沒計入已結算金額。",
          }),
        ]),
        ...stale.map(optionRow),
      ])
    );
  }
  return frag;
}

function viewReconciliation() {
  const frag = document.createDocumentFragment();
  frag.appendChild(el("h1", { class: "reconcile-title", text: "對帳中心" }));
  frag.appendChild(schwabPositionsBox());
  frag.appendChild(baselinePanel());
  frag.appendChild(marketBar());
  frag.appendChild(el("p", { class: "muted", text: "差額＝App 減券商。同來源相符不等於獨立對帳完成；— 代表缺少資料，不是零。新增基準只保留對照，不會修改交易。" }));
  const rows = reconcile({ positions: state.positions, lots: state.lots, book: computeBook(state.trades) }).filter(inMarket);
  if (!rows.length) frag.appendChild(blankslate("尚無可對帳資料", "請先同步券商資料或匯入交易紀錄。"));
  for (const row of rows) {
    const number = v => Number.isFinite(v) ? fmtNum(v, 2) : "—";
    const metric = (label, broker, app) => el("div", { class: "reconcile-metric" }, [
      el("span", { text: label }), el("span", { class: "mono", text: number(broker) }),
      el("span", { class: "mono", text: number(app) }),
      el("span", { class: "mono", text: Number.isFinite(broker) && Number.isFinite(app) ? number(app - broker) : "—" }),
    ]);
    frag.appendChild(el("section", { class: "box" }, [
      el("div", { class: "box-header" }, [symbolLabel(row.symbol, row.market), el("span", { class: "muted", text: row.currency })]),
      el("div", { class: "box-body" }, [
        el("p", { class: "row-sub", text: row.sourceLabel }),
        el("div", { class: "reconcile-metric reconcile-heading" }, ["項目", "券商", "App／批次", "差額"].map(text => el("span", { text }))),
        metric("股數", row.brokerShares, row.appShares),
        metric("成本", row.brokerCost, row.appCost),
        metric("未實現", row.brokerPnl, row.appPnl),
        el("ul", { class: "reconcile-notes" }, row.messages.map(text => el("li", { text }))),
      ]),
    ]));
  }
  return frag;
}

function viewTrash() {
  const frag = document.createDocumentFragment();
  frag.appendChild(el("h1", { class: "reconcile-title", text: "匯入紀錄" }));
  frag.appendChild(el("p", { class: "muted", text: "只記錄新版按下確認的匯入。新版有備份者可撤銷；之後修改過的資料不覆蓋。跨批次可能部分完成，進行中也可能表示頁面已關閉，請先核對。" }));
  if (state.importRunsError) frag.appendChild(el("div", { class: "flash", text: state.importRunsError }));
  const labels = { running: "進行中／結果待確認", completed: "已完成", interrupted: "已中斷，請核對", rejected: "檢查未通過，未寫入任何資料",
    undoing: "撤銷中／結果待確認", undo_partial: "撤銷未完成，請核對後重試", undone: "已撤銷" };
  for (const run of state.importRuns) {
    const feedback = el("p", { class: "row-sub", role: "status" });
    // 前置檢查（audit）之前就中斷的，一筆都沒寫入
    if (run.status === "interrupted" && !run.audit) run.status = "rejected";
    const undoButton = run.journalVersion === 1 && ["completed", "interrupted", "undo_partial"].includes(run.status)
      ? el("button", { class: "btn btn-sm btn-danger", text: "撤銷這次匯入", onclick: async event => {
        if (!confirm("將移除本次新增資料，還原被覆寫的資料。之後已修改者會擋下，可能部分完成。確定撤銷？")) return;
        event.currentTarget.disabled = true;
        try { await undoImport(run.id); } catch (err) { feedback.textContent = err.message; }
      } }) : null;
    frag.appendChild(el("section", { class: "box" }, [el("div", { class: "box-body" }, [
      el("div", { class: "row-title", style: "overflow-wrap:anywhere", text: run.filename || "嘉信 JSON" }),
      el("div", { class: "row-sub", text: String(run.startedAt || "") + " · " + (labels[run.status] || "待確認") }),
      el("p", { class: "row-sub", text: "原檔 " + run.sourceRows + " 列 · 已確認寫入 " + (run.confirmed ?? 0) + " 筆 · 異常 " + (run.anomalyRows ?? 0) + " 列" }),
      el("p", { class: "row-sub", text: run.audit ? "交易／股利：新增 " + run.audit.newRecords + " 筆、既有 " + run.audit.existingRecords + " 筆" : "前置檢查尚未完成" }),
      undoButton, feedback,
      run.undoError ? el("p", { class: "row-sub", style: "overflow-wrap:anywhere", text: run.undoError }) : null,
      run.error && run.status !== "completed" ? el("p", { class: "row-sub loss", style: "overflow-wrap:anywhere", text: "原因：" + run.error }) : null,
    ])]));
  }
  if (!state.importRuns.length && !state.importRunsError) frag.appendChild(el("p", { class: "muted", text: "尚無新版匯入紀錄。" }));
  frag.appendChild(el("h1", { class: "reconcile-title", text: "垃圾桶" }));
  frag.appendChild(el("p", { class: "muted", text: "保存新版移除的手動／匯入交易及備註。還原不會覆蓋已存在的交易；舊版已永久刪除的資料無法追回。目前不自動清空。" }));
  if (state.trashError) frag.appendChild(el("div", { class: "flash", text: state.trashError }));
  else if (!state.trash.length) frag.appendChild(blankslate("垃圾桶是空的", "之後刪除的交易會保留在這裡。"));
  for (const item of state.trash) {
    const status = el("div", { class: "row-sub", role: "status" });
    const button = el("button", { class: "btn btn-sm", text: "還原", onclick: async () => {
      button.disabled = true;
      try { await restoreFromTrash(item.id); }
      catch (err) { status.textContent = err.message; button.disabled = false; }
    } });
    frag.appendChild(el("div", { class: "box" }, [el("div", { class: "box-body" }, [
      el("div", { class: "row-title", text: (item.data?.symbol || "未知代號") + " · " + (item.data?.side === "buy" ? "買進" : "賣出") }),
      el("p", { class: "row-sub", text: "移除時間：" + String(item.deletedAt || "未知") }), button, status,
    ])]));
  }
  return frag;
}

let snapshotBucket = "day";
let snapshotMetric = "total";
function viewSnapshots() {
  const frag = document.createDocumentFragment();
  frag.appendChild(el("h1", { class: "reconcile-title", text: "每日資產快照" }));
  frag.appendChild(el("p", { class: "muted", text: "總資產包含股票、選擇權淨市值及當日確認現金；估值完整才顯示，這不是報酬率。同日保留最後同步，週／月／年取期末最後快照，不補造缺少日期。" }));
  frag.appendChild(segmented([["total", "含現金總資產"], ["holdings", "僅股票市值"]], snapshotMetric, v => { snapshotMetric = v; render(); }));
  frag.appendChild(segmented([["day", "日"], ["week", "週"], ["month", "月"], ["year", "年"]], snapshotBucket, v => { snapshotBucket = v; render(); }));
  if (state.snapshotsError) frag.appendChild(el("div", { class: "flash", text: state.snapshotsError }));
  const periods = new Map();
  for (const s of state.snapshots) {
    const date = new Date(s.date + "T12:00:00");
    if (!Number.isFinite(+date)) continue;
    const b = bucketKey(date, snapshotBucket);
    periods.set(b.key, { ...s, label: b.label });
  }
  const records = [...periods.values()];
  if (!records.length) frag.appendChild(blankslate("尚未累積快照", "部署後的下一次排程會開始記錄，無法還原過去沒有保存的資產狀態。"));
  else if (records.every(s => snapshotMetric === "total" ? s.complete && Number.isFinite(s.totalAssetsTwd) : s.holdingsComplete && Number.isFinite(s.knownHoldingsValueTwd))) {
    frag.appendChild(el("div", { class: "box" }, [el("div", { class: "box-header", text: snapshotMetric === "total" ? "含現金總資產 · TWD" : "股票市值 · TWD（非完整總資產）" }),
      el("div", { class: "chart-wrap" }, [lineChart(records.map(s => ({ label: s.label, value: snapshotMetric === "total" ? s.totalAssetsTwd : s.knownHoldingsValueTwd })), "TWD")])]));
  } else frag.appendChild(el("div", { class: "flash", text: "部分期間估值不完整，暫不連成趨勢線；以下保留已知市值及缺漏原因。" }));
  for (const s of records.slice().reverse()) frag.appendChild(el("section", { class: "box" }, [
    el("div", { class: "box-header", text: s.label + " · " + s.date }),
    el("div", { class: "box-body" }, [el("div", { class: "mono", text: "已知持股市值 " + fmtMoney(s.knownHoldingsValueTwd, "TWD") }),
      el("p", { class: "row-sub", text: "擷取時間 " + s.capturedAt }),
      el("p", { class: "mono", text: "已確認現金 " + (s.cashValueTwd == null ? "—" : fmtMoney(s.cashValueTwd, "TWD")) }),
      el("p", { class: "mono", text: "選擇權淨市值 " + (s.optionValueTwd == null ? "—" : fmtMoney(s.optionValueTwd, "TWD")) }),
      el("p", { class: "mono", text: "含現金總資產 " + (s.complete && Number.isFinite(s.totalAssetsTwd) ? fmtMoney(s.totalAssetsTwd, "TWD") : "—（資料未完整）") }),
      el("p", { class: "row-sub", text: (s.issues || []).join("；") }),
    ]),
  ]));
  return frag;
}

function viewAccount() {
  const frag = document.createDocumentFragment();
  const status = el("p", { class: "row-sub", role: "status" });
  const user = auth.currentUser;
  frag.appendChild(el("h1", { class: "reconcile-title", text: "我的帳號" }));
  const backupButton = el("button", { class: "btn", text: "下載個人資料備份", onclick: async () => {
    const uid = session.uid;
    backupButton.disabled = true;
    status.textContent = "正在讀取個人資料，請勿切換帳號或同時匯入。";
    try {
      const backup = await buildPersonalBackup({ uid, currentUid: () => session.uid,
        readCollection: async path => {
          const snap = await getDocs(collection(db, "users", uid, ...path.split("/")));
          return snap.docs.map(d => ({ id: d.id, data: d.data() }));
        } });
      if (session.uid !== uid) throw new Error("帳號已變更，未產生下載。");
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = el("a", { class: "btn", href: url, download: "stock-journal-backup-" + new Date().toISOString().slice(0, 10) + ".json", text: "備份完成，點此儲存 JSON（5 分鐘內）" });
      status.replaceChildren(link);
      setTimeout(() => { URL.revokeObjectURL(url); link.removeAttribute("href"); link.textContent = "下載連結已過期，請重新產生備份。"; }, 300000);
    } catch (err) { status.textContent = "備份失敗：" + err.message; }
    finally { backupButton.disabled = false; }
  } });
  frag.appendChild(el("section", { class: "box" }, [el("div", { class: "box-body" }, [
    el("p", { text: "Email：" + (session.email || "") }),
    el("p", { class: "mono", style: "overflow-wrap:anywhere", text: "UID：" + (session.uid || "") }),
    el("p", { text: user?.emailVerified ? "信箱已驗證" : "信箱尚未驗證" }),
    !user?.emailVerified ? el("button", { class: "btn", text: "寄送驗證信", onclick: async event => {
      if (!user || auth.currentUser !== user) return;
      event.currentTarget.disabled = true;
      try { await sendEmailVerification(user); status.textContent = "驗證信已寄出，完成後請重新登入。"; }
      catch { status.textContent = "寄送失敗，請稍後重試。"; }
    } }) : null,
    backupButton, status,
    el("p", { class: "row-sub", text: "備份包含財務明細、垃圾桶與匯入還原紀錄，請妥善保存，不要上傳公開網站。這是逐次讀取備份，非同一瞬間快照；不含密碼、服務金鑰、共用行情或其他帳號。目前不提供整份備份還原。" }),
  ])]));
  return frag;
}

function viewCashflows() {
  const frag = document.createDocumentFragment();
  frag.appendChild(el("h1", { class: "reconcile-title", text: "入出金紀錄" }));
  frag.appendChild(cashBalanceForm());
  frag.appendChild(el("p", { class: "muted", text: "只記錄投資帳戶整體的外部存入／提領；台美券商間轉帳、股票買賣、股利不是外部入出金。淨投入不是現金餘額，也不是損益。尚未自動從券商匯入。" }));
  if (state.cashflowsError) frag.appendChild(el("div", { class: "flash", text: state.cashflowsError }));
  const totals = cashflowTotals(state.cashflows);
  frag.appendChild(el("p", { class: "mono", text: "已記錄淨投入：" + fmtMoney(totals.TWD, "TWD") + " · " + fmtMoney(totals.USD, "USD") }));
  const form = el("form", { class: "box-body" });
  const fields = {};
  for (const [key, label, type] of [["date", "日期", "date"], ["amount", "金額（正數）", "text"], ["fxRate", "當日 USD/TWD 匯率（美元必填；台幣免填）", "text"], ["note", "備註（選填）", "text"]]) {
    const id = "cashflow-" + key;
    fields[key] = el("input", { id, type, ...(key === "note" ? { maxlength: "300" } : key === "fxRate" ? { inputmode: "decimal" } : { required: "" }), ...(key === "amount" ? { inputmode: "decimal" } : {}) });
    form.appendChild(el("div", { class: "field" }, [el("label", { for: id, text: label }), fields[key]]));
  }
  for (const [key, label, options] of [["currency", "幣別", [["TWD", "台幣"], ["USD", "美元"]]], ["direction", "類型", [["deposit", "入金"], ["withdrawal", "出金"]]]]) {
    fields[key] = el("select", { id: "cashflow-" + key }, options.map(([value, text]) => el("option", { value, text })));
    form.appendChild(el("div", { class: "field" }, [el("label", { for: "cashflow-" + key, text: label }), fields[key]]));
  }
  const status = el("p", { class: "row-sub", role: "status" });
  const submit = el("button", { class: "btn btn-primary", type: "submit", text: "新增紀錄" });
  const uid = session.uid;
  form.onsubmit = async event => {
    event.preventDefault(); submit.disabled = true;
    try {
      const now = new Date();
      const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
      const value = validateCashflow(Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.value])), today);
      if (!uid || session.uid !== uid) throw new Error("帳號已變更，請重新開啟頁面。");
      if (!form.cashflowRef) form.cashflowRef = doc(collection(db, "users", uid, "cashflows"));
      await runTransaction(db, async tx => {
        const existing = await tx.get(form.cashflowRef);
        if (session.uid !== uid) throw new Error("帳號已變更。");
        if (existing.exists()) throw new Error("這次提交已有紀錄，請重新整理核對，勿重複新增。");
        tx.set(form.cashflowRef, { ...value, createdAt: now.toISOString() });
      });
      status.textContent = "已新增。";
    } catch (err) { status.textContent = err.message; submit.disabled = false; }
  };
  form.append(submit, status);
  frag.appendChild(el("section", { class: "box" }, [form]));
  for (const row of state.cashflows) {
    const feedback = el("p", { class: "row-sub", role: "status" });
    frag.appendChild(el("section", { class: "box" }, [el("div", { class: "box-body" }, [
      el("div", { class: "row-title", text: row.date + " · " + (row.direction === "deposit" ? "入金" : "出金") + " " + fmtMoney(row.amount, row.currency) + (row.status === "void" ? "（已作廢）" : "") }),
      el("p", { class: "row-sub", text: (row.note || "") + (row.currency === "USD" ? " · 當日匯率 " + (row.fxRate || "未填，績效暫不可用") : "") }),
      row.status === "active" ? el("button", { class: "btn btn-sm", text: "作廢", onclick: async event => {
        if (!confirm("作廢此筆入出金？原紀錄會保留，不再計入淨投入。")) return;
        event.currentTarget.disabled = true;
        try {
          if (session.uid !== uid) throw new Error("帳號已變更。");
          await updateDoc(doc(db, "users", uid, "cashflows", row.id), { status: "void", voidedAt: new Date().toISOString() });
        } catch (err) { feedback.textContent = err.message; }
      } }) : null, feedback,
    ])]));
  }
  return frag;
}

function schwabCashInfo() {
  const p = state.schwabPositions;
  return p && typeof p.cash === "number" ? { amount: p.cash, asOf: p.asOf, asOfDate: p.asOfDate } : null;
}

function cashBalanceForm() {
  const form = el("form", { class: "box-body" });
  form.appendChild(el("h2", { class: "row-title", text: "確認目前現金餘額" }));
  form.appendChild(el("p", { class: "row-sub", text: `請依券商帳戶填寫台美所有投資帳戶的淨現金；負債填負數，沒有餘額填 0。這不是入出金，也不含股票市值。確認後最多沿用 ${CASH_CARRY_DAYS} 天，但該幣別一有交易、配息或入出金就需要重新確認。` }));

  // 目前快照會用到的現金狀態
  const activity = cashActivity({ trades: state.trades, dividends: state.dividends, lots: state.lots,
    realized: state.realized, cashflows: state.cashflows, options: state.options });
  const schwabCash = schwabCashInfo();
  const status = state.cashBalance ? cashStatus(state.cashBalance, new Date(), { brokerCash: state.brokerCash, activity, schwabCash }) : null;
  const sourceName = { sinopac: "永豐自動", "schwab-positions": "嘉信持股檔", manual: "手動確認" };
  for (const currency of ["TWD", "USD"]) {
    const st = status?.[currency];
    form.appendChild(el("p", { class: st?.ok ? "row-sub" : "row-sub loss", text: currency + "：" + (!st ? "尚未確認"
      : st.ok ? `${fmtMoney(st.amount, currency, 2)}（${sourceName[st.source] || st.source}，${fmtDate(new Date(st.asOf))}）`
      : currency === "USD" && state.cashBalance?.usdSource === "schwab"
        ? "需要重新匯入嘉信持股檔（超過 " + CASH_CARRY_DAYS + " 天，或匯出當天之後有美元交易、配息或入出金）"
        : "需要重新確認（超過期限、確認後有異動，或永豐自動餘額未更新）") }));
  }

  const bc = state.brokerCash;
  const useSinopac = el("input", { type: "checkbox" });
  useSinopac.checked = state.cashBalance?.twdSource === "sinopac";
  if (bc) {
    const pending = (bc.settlements || []).filter((r) => r.T >= 1).map((r) => `T+${r.T} ${fmtMoney(r.amount, "TWD")}`).join("、") || "無";
    form.appendChild(el("p", { class: "row-sub", text:
      `永豐交割戶（${fmtDate(new Date(bc.asOf))} 同步）：餘額 ${fmtMoney(bc.accBalance, "TWD")}，待交割 ${pending}，淨額 ${fmtMoney(bc.net, "TWD")}。` +
      "第一次使用請先跟券商 App 的交割金額核對；正負號與時點尚未用真實帳戶驗證。" }));
    form.appendChild(el("label", {}, [useSinopac, " 台幣現金改用永豐交割戶淨額（每天自動更新，不用再手動確認台幣）"]));
  }
  const useSchwab = el("input", { type: "checkbox" });
  useSchwab.checked = state.cashBalance?.usdSource === "schwab";
  if (schwabCash || useSchwab.checked) {
    form.appendChild(el("p", { class: "row-sub", text: schwabCash
      ? `嘉信持股檔（美東 ${schwabCash.asOfDate} 匯出）：Cash & Cash Investments ${fmtMoney(schwabCash.amount, "USD", 2)}。`
      : "尚未匯入嘉信持股檔。" }));
    form.appendChild(el("label", {}, [useSchwab, " 美元現金改用嘉信持股檔（之後有美元交易或配息時，重新匯入持股檔即可）"]));
  }

  const fields = {};
  for (const currency of ["TWD", "USD"]) {
    fields[currency] = el("input", { id: "balance-" + currency, inputmode: "decimal" });
    const prior = state.cashBalance?.balances?.[currency];
    if (typeof prior === "number") fields[currency].placeholder = "上次 " + prior;
    form.appendChild(el("div", { class: "field" }, [el("label", { for: "balance-" + currency, text: currency + " 淨現金餘額" }), fields[currency]]));
  }
  const syncTwdField = () => {
    fields.TWD.disabled = useSinopac.checked;
    if (useSinopac.checked) fields.TWD.value = "";
  };
  useSinopac.addEventListener("change", syncTwdField);
  syncTwdField();
  const syncUsdField = () => {
    fields.USD.disabled = useSchwab.checked;
    if (useSchwab.checked) fields.USD.value = "";
  };
  useSchwab.addEventListener("change", syncUsdField);
  syncUsdField();
  const confirmed = el("input", { type: "checkbox", required: "" });
  form.appendChild(el("label", {}, [confirmed, " 我已核對所有投資帳戶，包含現金負債"]));
  const button = el("button", { type: "submit", class: "btn", text: "儲存現金餘額" });
  const statusLine = el("p", { class: "row-sub", role: "status" });
  const uid = session.uid;
  form.onsubmit = async event => {
    event.preventDefault(); button.disabled = true;
    try {
      const value = validateCashBalance({ TWD: fields.TWD.value, USD: fields.USD.value, confirmed: confirmed.checked,
        twdSource: useSinopac.checked ? "sinopac" : "manual", usdSource: useSchwab.checked ? "schwab" : "manual" });
      if (!uid || session.uid !== uid) throw new Error("帳號已變更。");
      await setDoc(doc(db, "users", uid, "settings", "cashBalance"), value);
      statusLine.textContent = "已儲存，後續排程的快照會採用；未重算之前的快照。";
    } catch (err) { statusLine.textContent = err.message; }
    finally { button.disabled = false; }
  };
  form.append(button, statusLine);
  return el("section", { class: "box" }, [form]);
}

function formField(form, label, attrs = {}) {
  const input = el("input", attrs);
  form.appendChild(el("label", { class: attrs.type === "checkbox" ? "data-field check-field" : "data-field" }, [el("span", { text: label }), input]));
  return input;
}

function optionMarkForm(o) {
  const form = el("form", { class: "box-body" });
  const current = optionValue(o, state.optionMarks[o.id]);
  form.appendChild(el("h2", { class: "row-title", text: o.underlying + " · " + o.expiry + " · " + o.strike + o.kind + " · 剩餘 " + o.remainingContracts + " 口" }));
  form.appendChild(el("p", { class: "row-sub", text: "券商整筆淨市值（USD），賣方負債填負數。不填權利金，不乘 100；調整合約也使用券商整筆市值。只供台灣日期當日後續快照使用，合約或交易變動即失效。" }));
  form.appendChild(el("p", { text: "當日確認：" + (current === null ? "尚未提供" : fmtMoney(current, "USD", 2)) }));
  const amount = formField(form, "整筆市值 USD", { inputmode: "decimal", required: "" });
  const confirmed = formField(form, "我已核對所有剩餘口數的券商總市值", { type: "checkbox", required: "" });
  const feedback = el("p", { role: "status", class: "row-sub" });
  const button = el("button", { class: "btn", type: "submit", text: "確認當日選擇權估值" });
  const uid = session.uid;
  form.onsubmit = async event => {
    event.preventDefault(); button.disabled = true;
    try {
      const mark = validateOptionMark(o, amount.value, confirmed.checked);
      if (!uid || uid !== session.uid) throw Error("帳號已變更。");
      await runTransaction(db, async tx => {
        const latest = await tx.get(doc(db, "users", uid, "options", o.id));
        if (uid !== session.uid || !latest.exists() || optionValue(latest.data(), mark) === null) throw Error("合約或帳號已變更，請重新核對。");
        tx.set(doc(db, "users", uid, "optionMarks", o.id), mark);
      });
      feedback.textContent = "已儲存，當日後續快照會採用。";
    } catch (err) { feedback.textContent = err.message; }
    finally { button.disabled = false; }
  };
  form.append(button, feedback);
  return el("section", { class: "box" }, [form]);
}

function baselinePanel() {
  const panel = el("section", { class: "box" });
  const form = el("form", { class: "box-body" });
  form.appendChild(el("h2", { class: "row-title", text: "新增券商對帳基準" }));
  form.appendChild(el("p", { class: "row-sub", text: "依券商明細逐檔填入，保存基準與此刻 App 比較結果。台美帳戶或多種持倉條件不可混填；不同時間的損益可能因行情變化而不同。" }));
  const fields = {};
  for (const [key, title, type] of [["symbol", "股票代號", "text"], ["asOf", "券商資料時間（本機時區）", "datetime-local"], ["shares", "股數", "text"], ["cost", "總成本（原幣）", "text"], ["pnl", "未實現損益（原幣）", "text"]]) fields[key] = formField(form, title, { type, required: "" });
  fields.market = el("select", { "aria-label": "市場" }, [["TW", "台股 TWD"], ["US", "美股 USD"]].map(([value, text]) => el("option", { value, text })));
  form.appendChild(fields.market);
  const confirmed = formField(form, "確認來源為券商，且已核對含息／費用定義", { type: "checkbox", required: "" });
  const status = el("p", { role: "status", class: "row-sub" });
  const button = el("button", { class: "btn", type: "submit", text: "保存對帳比較" });
  const uid = session.uid;
  form.onsubmit = async event => {
    event.preventDefault(); button.disabled = true;
    try {
      const now = new Date();
      const baseline = validateBaseline({ ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.value])), confirmed: confirmed.checked }, now);
      if (!uid || uid !== session.uid) throw Error("帳號已變更。");
      if (!form.baselineRef) form.baselineRef = doc(collection(db, "users", uid, "reconciliationBaselines"));
      const comparison = compareBaseline(baseline, allPositions(), now.toISOString());
      await runTransaction(db, async tx => {
        const existing = await tx.get(form.baselineRef);
        if (uid !== session.uid || existing.exists()) throw Error("帳號已變更或這次提交已有紀錄，請重新整理核對。");
        tx.set(form.baselineRef, { ...baseline, comparison });
      });
      status.textContent = "已保存，不會更改原始交易。";
    } catch (err) { status.textContent = err.message; button.disabled = false; }
  };
  form.append(button, status); panel.appendChild(form);
  if (state.baselinesError) panel.appendChild(el("p", { class: "flash", text: state.baselinesError }));
  for (const b of state.baselines.slice(0, 50)) {
    const body = el("div", { class: "box-body" }, [el("h3", { class: "row-title", text: b.symbol + " · " + b.currency }),
      el("p", { class: "row-sub", text: "券商 " + b.asOf + " · App 擷取 " + b.comparison?.appAt })]);
    body.appendChild(el("div", { class: "reconcile-metric reconcile-heading" }, ["項目", "券商", "App", "差額"].map(text => el("span", { text }))));
    for (const [key, label] of [["shares", "股數"], ["cost", "成本"], ["pnl", "未實現"]]) {
      const m = b.comparison?.metrics?.[key] || {};
      body.appendChild(el("div", { class: "reconcile-metric" }, [label, ...[m.broker, m.app, m.delta].map(v => Number.isFinite(v) ? fmtNum(v, 2) : "—")].map(text => el("span", { text }))));
    }
    body.appendChild(el("p", { class: "row-sub", text: b.comparison?.warning || "待核對" }));
    panel.appendChild(body);
  }
  if (state.baselines.length > 50) panel.appendChild(el("p", { class: "row-sub", text: "顯示最近 50 筆；完整歷史包含在個人備份。" }));
  return panel;
}

function viewPerformance() {
  const frag = document.createDocumentFragment();
  frag.appendChild(el("h1", { class: "reconcile-title", text: "現金流調整後績效" }));
  frag.appendChild(el("p", { class: "muted", text: "以完整總資產快照及外部入出金，計算連結 Modified Dietz 近似報酬；日期型入出金採日末權重，非精確 TWR。快照並非統一收盤，區間越長或大額入出金越多，誤差可能越大。最大回撤只代表已保存觀測點，不含盤中低點。" }));
  const form = el("form", { class: "box box-body" });
  const whole = state.snapshots.filter((s) => s.complete && Number.isFinite(s.totalAssetsTwd));
  const start = formField(form, "起日（需有完整快照）", { type: "date", required: "", value: whole[0]?.date || "" });
  const end = formField(form, "迄日（需有完整快照）", { type: "date", required: "", value: whole.at(-1)?.date || "" });
  const benchmark = el("select", { "aria-label": "比較基準" }, [["SPY", "SPY · 美股"], ["0050", "0050 · 台股"]].map(([value, text]) => el("option", { value, text })));
  form.appendChild(benchmark);
  const confirmed = formField(form, "我確認入出金已完整登錄，起迄日快照均已包含當日入出金（無入出金也需確認）", { type: "checkbox", required: "" });
  form.appendChild(el("button", { class: "btn btn-primary", type: "submit", text: "計算績效" }));
  const output = el("div", { "aria-live": "polite" });
  form.onsubmit = event => {
    event.preventDefault(); output.replaceChildren();
    try {
      if (!state.snapshotsLoaded || !state.cashflowsLoaded || state.snapshotsError || state.cashflowsError) throw Error("快照或入出金尚未成功讀取。");
      const r = performanceReport(state.snapshots, state.cashflows, { start: start.value, end: end.value, benchmark: benchmark.value, confirmed: confirmed.checked });
      const pct = n => fmtNum(n * 100, 2) + "%";
      output.appendChild(el("div", { class: "stat-grid" }, [statTile("調整後近似報酬", pct(r.totalReturn), "連結 Modified Dietz"), statTile("觀測點最大回撤", pct(r.maxDrawdown), r.intervals + " 個區間"), statTile("資產增減扣除淨投入", fmtMoney(r.profit, "TWD"), "包含匯率影響；非報稅所得"), statTile("同期基準價格報酬", r.benchmarkReturn === null ? "—" : pct(r.benchmarkReturn), benchmark.value + " · 換算台幣、不含配息")]));
      output.appendChild(box("調整後指數 · 起點 100（相鄰觀測點等距，非每日等距）", [el("div", { class: "chart-wrap" }, [lineChart(r.points.map(p => ({ label: p.date, value: p.index })), "INDEX")])]));
      if (r.benchmarkPoints.length) output.appendChild(box("基準價格指數 · 起點 100（與投資組合使用同組快照日期）", [el("div", { class: "chart-wrap" }, [lineChart(r.benchmarkPoints.map(p => ({ label: p.date, value: p.index })), "INDEX")])]));
      else output.appendChild(el("p", { class: "flash", text: "所選期間缺少完整基準行情，暫不比較，不補造歷史行情。基準從部署後快照開始累積。" }));
      output.appendChild(el("p", { class: "row-sub", text: "基準是 Yahoo 行情來源的價格報酬，不含股息再投資、手續費及稅，不能當作總報酬基準。長假可能使用最近四日內行情；請以原始時間戳核對。" }));
    } catch (err) { output.appendChild(el("p", { class: "flash", text: err.message })); }
  };
  frag.append(form, output);
  return frag;
}

const ROUTES = {
  "/performance": viewPerformance,
  "/cashflows": viewCashflows,
  "/account": viewAccount,
  "/snapshots": viewSnapshots,
  "/trash": viewTrash,
  "/reconciliation": viewReconciliation,
  "/": viewDashboard,
  "/positions": viewPositions,
  "/ledger": viewLedger,
  "/options": viewOptionsScreen,
  "/realized": viewRealized,
  "/chart": viewChart,
  "/exposure": viewExposure,
  "/stats": viewStats,
  "/dividends": viewDividends,
  "/reminders": viewReminders,
  "/report": viewReport,
  "/settings": viewSettings,
};

// 手動交易頁已併進交易紀錄，舊的 #/trades 連結與書籤繼續有效
const ROUTE_ALIASES = { "/trades": "/ledger" };

function currentRoute() {
  const hash = location.hash.replace(/^#/, "") || "/";
  const route = ROUTE_ALIASES[hash] || hash;
  if (motionOn()) { if (route === "/more" || route === "/pnl" || route.startsWith("/stock/")) return route; }
  else if (route.startsWith("/stock/")) return "/positions";
  else if (route === "/pnl") return "/realized";
  return ROUTES[route] ? route : "/";
}

// Firestore 監聽一次登入會連續觸發十幾次；合併到下一個畫格只重繪一次。
// 使用者正在畫面上的表單輸入時先不重繪，不然打到一半的字會被整頁重建清掉；離開欄位後再補。
let renderQueued = false;
function formFocused() {
  const a = document.activeElement;
  if (!a || !a.closest?.("#view")) return false;
  // 新版日誌的日期滑桿停在焦點上時照樣更新：那裡只改數值，不會重建
  if (a.type === "range" && a.closest(".mo-page")) return false;
  // 送出按鈕也算：按下到放開之間重繪會讓這次點擊落空
  return /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || !!a.closest("form");
}
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    if (formFocused()) { pendingRender = true; return; }
    render();
  });
}
let pendingRender = false;
document.addEventListener("focusout", () => {
  if (!pendingRender) return;
  // 等焦點移到下一個欄位（或按鈕）再判斷，Tab 換欄時不重繪
  setTimeout(() => {
    if (pendingRender && !formFocused()) { pendingRender = false; render(); }
  }, 150);
});

// 次要分頁收在「更多」：目前頁面在裡面時自動展開，讓人看得到自己在哪一頁。
let moreNavOpen = false;
function syncMoreNav(route) {
  const more = document.getElementById("moreNav");
  const button = document.getElementById("tabnavMore");
  if (!more || !button) return;
  const inMore = !!more.querySelector(`a[data-route="${route}"]`);
  const open = moreNavOpen || inMore;
  more.classList.toggle("hidden", !open);
  button.setAttribute("aria-expanded", String(open));
  button.classList.toggle("has-active", inMore);
}
document.getElementById("tabnavMore")?.addEventListener("click", () => {
  const more = document.getElementById("moreNav");
  const inMore = !!more?.querySelector("a.active");
  // 目前頁就在「更多」裡時不收合，不然使用者會找不到自己在哪
  moreNavOpen = inMore ? true : !moreNavOpen;
  syncMoreNav(currentRoute());
});
document.getElementById("moreNav")?.addEventListener("click", (e) => {
  if (e.target.closest("a")) moreNavOpen = false;
});

function render() {
  if (!state.ready) return;
  pendingRender = false;
  const route = currentRoute();
  for (const a of document.querySelectorAll(".tabnav a")) {
    a.classList.toggle("active", a.dataset.route === route);
  }
  syncMoreNav(route);
  const view = document.getElementById("view");
  const mo = motionOn();
  document.body.classList.toggle("mo", mo);
  if (mo && motion().handles(route)) {
    view.dataset.route = "mo";
    try { motion().render(route, view); } catch (err) { motion().leave(); view.replaceChildren(blankslate("資料需要核對", err.message)); }
    return;
  }
  motionInstance?.leave();
  if (!mo) motionInstance?.closeAll();
  try {
    const routeChanged = view.dataset.route !== route;
    view.replaceChildren(ROUTES[route]());
    view.dataset.route = route;
    enhanceView(view, route, routeChanged);
    if (mo) {
      // 提醒集中在「更多」，沿用舊內容的頁面不再每頁重複
      motion().frame(route, document.querySelector(`.tabnav a[data-route="${route}"]`)?.textContent || "", view);
      if (routeChanged) window.scrollTo(0, 0);
      return;
    }
    const age = syncAgeDays();
    if (age !== null && age > SYNC_STALE_DAYS) {
      view.prepend(el("div", { class: "flash flash-danger", role: "alert", text:
        `已經 ${Math.floor(age)} 天沒有同步，持股、現價與快照都停在 ${fmtDate(new Date(Date.now() - age * DAY_MS))}。` +
        "請到 GitHub → Actions 確認「Sync Trading Data」沒有被停用或持續失敗。" }));
    }
    const issues = computeBook(state.trades).issues.filter(inMarket);
    const wrongMarket = wrongMarketGroups();
    if (wrongMarket.length) view.prepend(wrongMarketFlash(wrongMarket));
    const incomplete = state.positions.filter(p => p.totalCost === null).filter(inMarket);
    if (issues.length || incomplete.length) {
      view.prepend(el("div", { class: "flash", role: "status", text:
        "部分合計，尚非完整績效：" +
        [...issues.map(i => i.symbol + " " + i.message),
         ...incomplete.map(p => p.symbol + " 券商尚未提供完整成本")].join("；") +
        "。未確認項目不計入成本／損益，原始交易仍可查閱。" }));
    }
  } catch (err) {
    view.replaceChildren(blankslate("資料需要核對", err.message));
  }
}

// 最近一次任何同步距今幾天。排程被 GitHub 停用時不會有任何通知，只能靠這裡看出來。
const SYNC_STALE_DAYS = 3;
function syncAgeDays() {
  const times = state.syncMeta.map((m) => m.lastSyncAt).filter(Boolean);
  if (!times.length) return null;
  return (Date.now() - Math.max(...times.map((d) => d.getTime()))) / DAY_MS;
}

// 同步狀態的來源代碼（Firestore syncMeta 文件 id）對應到畫面上的中文名稱
const SYNC_LABEL = { quotes: "美股報價", sinopac: "永豐", fx: "匯率", symbols: "代號名稱", calendar: "行事曆" };

function renderSyncBadge() {
  const badge = document.getElementById("syncBadge");
  if (!badge) return;
  if (!state.syncMeta.length) {
    badge.textContent = "尚未同步";
    return;
  }
  const latest = state.syncMeta
    .filter((m) => m.lastSyncAt)
    .sort((a, b) => b.lastSyncAt - a.lastSyncAt)[0];
  const label = (m) => SYNC_LABEL[m.id] || m.id;
  const failed = state.syncMeta.filter((m) => !m.lastSuccess).map(label);
  const partial = state.syncMeta.filter(m => m.lastStatus === "partial").map(label);
  const when = latest ? fmtDate(latest.lastSyncAt) : "—";
  const age = syncAgeDays();
  const stale = age !== null && age > SYNC_STALE_DAYS;
  badge.classList.toggle("stale", stale);
  badge.textContent = stale ? `已 ${Math.floor(age)} 天未同步` : failed.length ? `${when} · ${failed.join("、")}同步失敗` :
    partial.length ? `${when} · ${partial.join("、")}部分未更新` : `同步 ${when}`;
  badge.title = state.syncMeta.filter(m => m.lastError).map(m => label(m) + "：" + m.lastError).join("\n");
}

/* ---------- theme ---------- */

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  document
    .querySelector('meta[name="theme-color"]')
    .setAttribute("content", theme === "dark" ? "#161b22" : "#24292f");
  try {
    localStorage.setItem("theme", theme);
  } catch {
    /* private mode */
  }
}

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem("theme");
  } catch {
    /* ignore */
  }
  const preferred =
    saved || (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  applyTheme(preferred);
  document.getElementById("themeBtn").addEventListener("click", toggleTheme);
}

/* ---------- auth + boot ---------- */

const AUTH_ERRORS = {
  "auth/invalid-email": "Email 格式不正確",
  "auth/invalid-credential": "帳號或密碼錯誤",
  "auth/wrong-password": "帳號或密碼錯誤",
  "auth/user-not-found": "找不到這個帳號",
  "auth/email-already-in-use": "這個 Email 已經註冊過了，改用登入即可",
  "auth/weak-password": "密碼至少要 6 個字",
  "auth/too-many-requests": "嘗試次數過多，稍後再試",
  "auth/network-request-failed": "網路連線失敗",
  "auth/operation-not-allowed": "Firebase 尚未啟用 Email/密碼登入",
};

// 註冊是開放的，任何人都能建 Firebase 帳號，所以「登入成功」不等於「可以用」。
// 真正的授權是 email 有沒有被列進 allowlist，而且判斷在 firestore.rules：
// 這個函式只是把結果反映到畫面上，改前端不會讓任何人多拿到一分權限。
async function checkAllowed(user) {
  // 擁有者永遠通過，不然名單被自己清空就沒人能再加人了
  if (user.uid === OWNER_UID) return true;
  if (!user.email || !user.emailVerified) return false;
  try {
    const snap = await getDoc(sharedDoc("allowlist", user.email.toLowerCase()));
    return snap.exists();
  } catch {
    // 規則拒絕讀取時一樣當成沒開通
    return false;
  }
}

// 同步腳本從 users 集合列出所有使用者，才知道要幫誰抓現價與代號名稱。
// 沒有這份 document，她的持股就不會被共用的行情同步涵蓋到。
async function ensureProfile(user) {
  try {
    await setDoc(
      doc(db, "users", user.uid),
      { email: user.email, lastSeenAt: new Date().toISOString() },
      { merge: true }
    );
  } catch {
    /* 寫不進去不影響瀏覽自己的資料，下次登入再試 */
  }
}

// 把 iPhone 自動放大的畫面縮回原樣。限制只掛一下子，之後仍可用兩指放大
function resetZoom() {
  const meta = document.querySelector('meta[name="viewport"]');
  if (!meta || !(window.visualViewport?.scale > 1.01)) return;
  const normal = meta.content;
  meta.content = normal + ", maximum-scale=1";
  setTimeout(() => { meta.content = normal; }, 400);
}

function initAuth() {
  const gate = document.getElementById("authGate");
  const form = document.getElementById("authForm");
  const errorBox = document.getElementById("authError");
  const submitBtn = document.getElementById("authSubmit");
  const modeBtn = document.getElementById("authModeBtn");
  const resetBtn = document.getElementById("authResetBtn");
  resetBtn.onclick = async () => {
    const input = document.getElementById("authEmail");
    if (!input.value.trim() || !input.checkValidity()) { input.reportValidity(); return; }
    resetBtn.disabled = true;
    errorBox.classList.remove("hidden");
    try {
      await sendPasswordResetEmail(auth, input.value.trim());
      errorBox.textContent = "若這個信箱可重設密碼，將收到重設信，請檢查垃圾郵件。";
    } catch (err) {
      errorBox.textContent = err.code === "auth/user-not-found" ? "若這個信箱可重設密碼，將收到重設信，請檢查垃圾郵件。" : "暫時無法寄送，請稍後再試。";
    } finally { resetBtn.disabled = false; }
  };
  const modeHint = document.getElementById("authModeHint");
  const pendingBox = document.getElementById("authPending");
  const pendingEmail = document.getElementById("authPendingEmail");
  const verifyBtn = el("button", {
    class: "btn", text: "寄送信箱驗證信",
    onclick: async () => {
      if (!auth.currentUser) return;
      verifyBtn.disabled = true;
      try {
        await sendEmailVerification(auth.currentUser);
        verifyBtn.textContent = "驗證信已寄出，完成後重新登入";
      } catch (err) {
        verifyBtn.textContent = "寄送失敗，請稍後重試";
        verifyBtn.disabled = false;
      }
    },
  });
  pendingBox.querySelector(".box-body").appendChild(verifyBtn);
  const settingsTab = document.querySelector('[data-route="/settings"]');

  let mode = "signin";

  function applyMode() {
    const signup = mode === "signup";
    submitBtn.textContent = signup ? "註冊" : "登入";
    modeBtn.textContent = signup ? "已經有帳號了？改用登入" : "第一次使用？註冊帳號";
    modeHint.textContent = signup
      ? "密碼至少 6 個字。註冊完如果看到「尚未開通」，請擁有者把你的 Email 加進開通名單。"
      : "";
    document.getElementById("authPassword").autocomplete = signup ? "new-password" : "current-password";
    errorBox.classList.add("hidden");
  }

  modeBtn.addEventListener("click", () => {
    mode = mode === "signup" ? "signin" : "signup";
    applyMode();
  });
  applyMode();

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    errorBox.classList.add("hidden");
    submitBtn.disabled = true;
    buttonState(submitBtn, "busy", mode === "signup" ? "註冊中" : "登入中");
    const email = document.getElementById("authEmail").value.trim();
    const password = document.getElementById("authPassword").value;
    try {
      if (mode === "signup") {
        await createUserWithEmailAndPassword(auth, email, password);
      } else {
        await signInWithEmailAndPassword(auth, email, password);
      }
    } catch (err) {
      errorBox.textContent = AUTH_ERRORS[err.code] || `${mode === "signup" ? "註冊" : "登入"}失敗：${err.code || err.message}`;
      errorBox.classList.remove("hidden");
    }
    buttonState(submitBtn, null);
    submitBtn.disabled = false;
  });

  for (const id of ["signOutBtn", "authPendingSignOut"]) {
    document.getElementById(id).addEventListener("click", () => signOut(auth));
  }

  onAuthStateChanged(auth, async (user) => {
    // 換帳號時先把前一個人的監聽全部收掉並清空 state，
    // 不然舊監聽會掛在別人的路徑上一直噴 permission-denied，資料也會殘留在畫面上
    unsubscribeAll();
    session.uid = user ? user.uid : null;
    session.email = user ? user.email : null;
    session.owner = !!user && user.uid === OWNER_UID;
    session.allowed = user ? await checkAllowed(user) : false;

    // 登入流程是非同步的，等 await 回來時使用者可能已經登出或換人，
    // 這時候這一輪的結果就過期了，不能拿去改畫面
    if (auth.currentUser !== user) return;

    const active = !!user && session.allowed;
    gate.classList.toggle("hidden", !!user);
    gate.classList.remove("is-booting");
    pendingBox.classList.toggle("hidden", !user || session.allowed);
    document.getElementById("topbar").classList.toggle("hidden", !active);
    document.getElementById("view").classList.toggle("hidden", !active);
    if (settingsTab) settingsTab.classList.toggle("hidden", !session.owner);

    if (user && !session.allowed) {
      pendingEmail.textContent = (user.email || "") + (user.emailVerified ? "" : "（尚未驗證信箱）") + " · UID：" + user.uid;
      pendingEmail.style.overflowWrap = "anywhere";
      verifyBtn.classList.toggle("hidden", user.emailVerified);
    }

    if (active) {
      state.ready = true;
      ensureProfile(user);
      subscribe();
      render();
      document.activeElement?.blur?.();
      setTimeout(resetZoom, 50);
    }
    if (!user) {
      document.getElementById("authPassword").value = "";
      mode = "signin";
      applyMode();
    }
  });
}

window.addEventListener("hashchange", () => { tradeDetail = null; render(); });

initTheme();
initAuth();

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => {
      /* 離線快取失敗不影響主要功能 */
    });
  });
}
