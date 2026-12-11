// 投資帳戶現金：使用者手動確認的餘額，加上可選的永豐自動餘額。
//
// 規則（快照與 App 共用）：
//   - 手動確認的金額最多沿用 CASH_CARRY_DAYS 天，但確認之後只要該幣別有任何交易、配息、
//     選擇權或入出金，這筆確認就不再沿用：現金一定已經變了，舊數字會讓總資產多算或少算。
//   - 台幣可選擇改用永豐交割戶淨額（餘額 + 待交割），需使用者在表單勾選才採用，
//     而且只採用 4 天內的同步結果。
//   - 美元可選擇改用最近一次匯入的嘉信持股檔現金（Cash & Cash Investments），同樣需勾選；
//     最多沿用 CASH_CARRY_DAYS 天，匯出當天（美東日期）或之後有任何美元動靜就不再採用。
//   - 任一幣別沒有可用數字就整份回 null，不拿 0 充數。
export const CASH_CARRY_DAYS = 31;
const BROKER_CASH_MAX_AGE_MS = 4 * 86400000;

export function validateCashBalance(input, now = new Date()) {
  if (input.confirmed !== true) throw new Error("請確認已包含所有投資帳戶現金與現金負債。");
  const twdSource = input.twdSource === "sinopac" ? "sinopac" : "manual";
  const usdSource = input.usdSource === "schwab" ? "schwab" : "manual";
  const balances = {};
  for (const currency of ["TWD", "USD"]) {
    const text = String(input[currency] ?? "").trim();
    const automatic = currency === "TWD" ? twdSource === "sinopac" : usdSource === "schwab";
    if (automatic && text === "") {
      balances[currency] = null;
      continue;
    }
    if (!/^-?\d+(\.\d{1,2})?$/.test(text)) throw new Error("兩種幣別都需填寫金額，沒有餘額請填 0，負債填負數。");
    const amount = Number(text);
    if (!Number.isFinite(amount) || Math.abs(amount) > 1e12) throw new Error("金額超出範圍。");
    balances[currency] = amount;
  }
  return { balances, confirmed: true, asOf: now.toISOString(), source: "manual", twdSource, usdSource };
}

// 以台北日期比較：Firestore 存的台北午夜是前一天 16:00Z，直接切 ISO 字串會差一天。
const TPE_OFFSET_MS = 8 * 3600000;
export function taipeiDay(v) {
  if (!v) return "";
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isFinite(+d) ? new Date(+d + TPE_OFFSET_MS).toISOString().slice(0, 10) : "";
}

const valid = (v) => typeof v === "number" && Number.isFinite(v);

// activity：[{ currency, at }]，at 是事件發生時間（交易日、配息日、入出金日…）
// schwabCash：{ amount, asOf, asOfDate }，來自 users/{uid}/brokerPositions/schwab（asOfDate 是美東日期）
export function cashForSnapshot(record, now = new Date(), { brokerCash = null, activity = [], schwabCash = null } = {}) {
  if (!record || record.confirmed !== true) return null;
  const confirmedAt = new Date(record.asOf);
  if (!Number.isFinite(+confirmedAt) || +confirmedAt > +now) return null;
  const sources = {};
  const balances = {};
  for (const currency of ["TWD", "USD"]) {
    if (currency === "TWD" && record.twdSource === "sinopac") {
      const at = new Date(brokerCash?.asOf);
      const age = +now - +at;
      if (brokerCash?.currency !== "TWD" || !valid(brokerCash.net) || !(age >= -300000 && age <= BROKER_CASH_MAX_AGE_MS)) return null;
      balances.TWD = brokerCash.net;
      sources.TWD = { source: "sinopac", asOf: brokerCash.asOf };
      continue;
    }
    if (currency === "USD" && record.usdSource === "schwab") {
      const at = new Date(schwabCash?.asOf);
      const age = +now - +at;
      if (!valid(schwabCash?.amount) || !/^\d{4}-\d{2}-\d{2}$/.test(schwabCash.asOfDate || "") ||
          !(age >= -300000 && age <= CASH_CARRY_DAYS * 86400000)) return null;
      // 匯出時間多半在開盤前，但收盤後匯出也可能；同日的事件一律視為「不確定是否已含」。
      const today = taipeiDay(now);
      if (activity.some((a) => {
        const day = taipeiDay(a.at);
        return a.currency === "USD" && day >= schwabCash.asOfDate && day <= today;
      })) return null;
      balances.USD = schwabCash.amount;
      sources.USD = { source: "schwab-positions", asOf: schwabCash.asOf };
      continue;
    }
    const amount = record.balances?.[currency];
    if (!valid(amount)) return null;
    if (+now - +confirmedAt > CASH_CARRY_DAYS * 86400000) return null;
    // 確認之後該幣別有動靜，現金一定變了。以日期比較（多數事件只有日期），同日的事件視為已含在確認裡。
    const confirmedDay = taipeiDay(confirmedAt);
    const today = taipeiDay(now);
    const changed = activity.some((a) => {
      const day = taipeiDay(a.at);
      return a.currency === currency && day > confirmedDay && day <= today;
    });
    if (changed) return null;
    balances[currency] = amount;
    sources[currency] = { source: "manual", asOf: record.asOf };
  }
  const asOfs = Object.values(sources).map((s) => s.asOf).sort();
  const manualOnly = Object.values(sources).every((s) => s.source === "manual");
  return { balances, sources, confirmed: true, asOf: asOfs[0], source: manualOnly ? "manual" : "mixed" };
}

// 給 App 顯示：每個幣別目前能不能用、為什麼不能用。
export function cashStatus(record, now = new Date(), { brokerCash = null, activity = [], schwabCash = null } = {}) {
  const out = {};
  for (const currency of ["TWD", "USD"]) {
    const only = { ...record, balances: { TWD: 0, USD: 0, [currency]: record?.balances?.[currency] } };
    // 只檢查這個幣別：另一個幣別給一個一定通過的值
    const probe = cashForSnapshot(
      currency === "TWD" ? { ...only, usdSource: "manual" } : { ...only, twdSource: "manual" },
      now,
      { brokerCash, schwabCash, activity: activity.filter((a) => a.currency === currency) },
    );
    out[currency] = probe ? { ok: true, ...probe.sources[currency], amount: probe.balances[currency] } : { ok: false };
  }
  return out;
}

// 會改變現金的事件。輸入可以是 Firestore 原始資料或 App 正規化後的資料（日期是 Date）。
const iso = (v) => (v instanceof Date ? (Number.isFinite(+v) ? v.toISOString() : "") : String(v || ""));
export function cashActivity({ trades = [], dividends = [], lots = [], realized = [], cashflows = [], options = [] } = {}) {
  const out = [];
  const push = (currency, at) => { if (currency && iso(at)) out.push({ currency, at: iso(at) }); };
  const cur = (r) => r.currency || (r.market === "US" ? "USD" : "TWD");
  for (const t of trades) push(cur(t), t.tradeDate);
  for (const d of dividends) push(cur(d), d.payDate);
  for (const l of lots) push(cur(l), l.tradeDate);
  for (const r of realized) push(cur(r), r.sellDate);
  for (const c of cashflows) if (c.status !== "void") push(c.currency, c.date);
  for (const o of options) { push(cur(o), o.openDate); push(cur(o), o.closeDate); }
  return out;
}
