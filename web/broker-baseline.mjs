export function validateBaseline(input, now = new Date()) {
  const symbol = String(input.symbol || "").trim().toUpperCase();
  if (!/^[A-Z0-9./-]{1,24}$/.test(symbol) || !["TW", "US"].includes(input.market)) throw Error("請填有效代號與市場。");
  const asOf = new Date(input.asOf);
  if (!input.asOf || !Number.isFinite(+asOf) || +asOf > +now) throw Error("請填券商明細實際時間，不可填未來時間。");
  const values = {};
  for (const key of ["shares", "cost", "pnl"]) {
    const text = String(input[key] ?? "").trim();
    if (!/^-?\d+(\.\d{1,6})?$/.test(text) || !Number.isFinite(Number(text)) || Math.abs(Number(text)) > 1e12 || (key !== "pnl" && Number(text) < 0)) throw Error("股數、成本及未實現損益都需明確填寫，沒有請填 0；融券部位暫不支援。");
    values[key] = Number(text);
  }
  if (!input.confirmed) throw Error("請確認資料來自券商且使用相同成本與損益定義。");
  return { symbol, market: input.market, currency: input.market === "TW" ? "TWD" : "USD", ...values,
    asOf: asOf.toISOString(), recordedAt: now.toISOString(), source: "manual-broker-statement" };
}
export function compareBaseline(baseline, positions, appAt) {
  const matches = positions.filter(p => p.symbol === baseline.symbol && p.market === baseline.market);
  const p = matches.length === 1 ? matches[0] : null;
  const values = { shares: p?.shares, cost: p?.totalCost, pnl: p?.unrealizedPnl };
  const metrics = Object.fromEntries(Object.entries(values).map(([k, v]) => [k,
    { broker: baseline[k], app: Number.isFinite(v) ? v : null, delta: Number.isFinite(v) ? v - baseline[k] : null }]));
  return { appAt, metrics, warning: !p ? "App 無唯一可比部位：可能缺交易、已隔離或同代號多帳戶，不能視為零庫存。" :
    "差額僅為當下數值比較，不自動判定通過。請核對報價時點、成本是否含息、手續費、公司行動及進出場紀錄。" };
}
