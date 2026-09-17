const taiwanDay = date => new Date(+date + 8 * 3600000).toISOString().slice(0, 10);
export function optionIdentity(o) {
  const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
  return JSON.stringify(canonical([o.underlying, o.expiry, o.kind, o.strike, o.side, o.remainingContracts,
    o.adjustment || null, o.events || []]));
}
export function validateOptionMark(o, value, confirmed, now = new Date()) {
  if (o.status !== "open" || !["long", "short"].includes(o.side) || o.currency !== "USD" ||
      !(o.remainingContracts > 0) || !Number.isInteger(o.remainingContracts) || !/^\d{4}-\d{2}-\d{2}$/.test(o.expiry || "") ||
      !Number.isFinite(Date.parse(o.expiry + "T00:00:00Z")) || new Date(o.expiry + "T00:00:00Z").toISOString().slice(0, 10) !== o.expiry || o.expiry < taiwanDay(now)) throw Error("合約不是可估值的有效未平倉部位，請先補齊結算紀錄。");
  const text = String(value).trim(), amount = Number(text);
  if (!/^-?\d+(\.\d{1,2})?$/.test(text) || !Number.isFinite(amount) || Math.abs(amount) > 1e12 ||
      (o.side === "short" ? amount > 0 : amount < 0)) throw Error("請填整筆部位市值（USD）：買方為正、賣方負債為負，可填 0，最多兩位小數。");
  if (!confirmed) throw Error("請確認金額是所有剩餘口數的總市值，不是每口報價或權利金。");
  return { amount, currency: "USD", identity: optionIdentity(o), asOf: now.toISOString(), source: "manual", confirmed: true };
}
export function optionValue(o, mark, now = new Date()) {
  try {
    if (!mark || !Number.isFinite(+new Date(mark.asOf)) || +new Date(mark.asOf) > +now || taiwanDay(new Date(mark.asOf)) !== taiwanDay(now) || mark.identity !== optionIdentity(o)) return null;
    return validateOptionMark(o, mark.amount, mark.confirmed, now).amount;
  } catch { return null; }
}
