// 手動交易表單的檢查規則（純函式，方便測試）。

// 台股代號是 4–6 位數字加可選的一個字母（2330、0050、00937B），美股代號以英文字母開頭（AAPL、BRK/B）。
// 9 碼的 CUSIP（美國債券、定存單，例：66405SCZ1、307359703）雖然以數字開頭，是美國證券。
export function guessMarket(symbol) {
  const s = String(symbol || "").trim().toUpperCase();
  if (/^[0-9][0-9A-Z]{7}[0-9]$/.test(s)) return "US";
  if (/^\d{4,6}[A-Z]?$/.test(s)) return "TW";
  if (/^\d/.test(s)) return null;
  if (/^[A-Za-z]/.test(s)) return "US";
  return null;
}

// 回傳 { errors, warnings }：errors 不能送出；warnings 要使用者再確認一次。
// heldShares：目前這一檔已知的持股（含永豐與手動），null 代表查不到。
export function checkManualTrade(t, heldShares) {
  const errors = [];
  const warnings = [];
  if (!t.symbol) errors.push("請輸入代號");
  if (!(t.quantity > 0)) errors.push("股數要大於 0");
  if (!(t.price > 0)) errors.push("成交價要大於 0");
  if (t.fee < 0 || t.tax < 0) errors.push("手續費與交易稅不能是負數");
  if (!t.date || Number.isNaN(Date.parse(t.date))) errors.push("日期無效");
  else if (Date.parse(t.date) > Date.now() + 86400000) errors.push("日期不能是未來");
  if (t.market === "TW" && t.quantity > 0 && !Number.isInteger(t.quantity)) errors.push("台股股數必須是整數");
  const guessed = guessMarket(t.symbol);
  if (guessed && guessed !== t.market) {
    warnings.push(`${t.symbol} 看起來是${guessed === "US" ? "美股" : "台股"}，但市場選的是${t.market === "US" ? "美股" : "台股"}`);
  }
  if (t.side === "sell" && t.quantity > 0) {
    const held = heldShares ?? 0;
    if (t.quantity > held + 0.000001) warnings.push(`賣出 ${t.quantity} 股超過目前已知持股 ${held} 股`);
  }
  return { errors, warnings };
}
