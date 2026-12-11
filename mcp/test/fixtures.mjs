// 合成資料，不含任何真實持股。
export const UID = "user-1";

const enc = (v) => {
  if (v === null) return { nullValue: null };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(enc) } };
  return { mapValue: { fields: encFields(v) } };
};
export const encFields = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, enc(v)]));

export const snapshot = (date, holdings, extra = {}) => ({
  date, capturedAt: date + "T06:00:00.000Z", schemaVersion: 3,
  holdings, fx: { rate: 32, updatedAt: date + "T05:00:00Z", base: "USD", quote: "TWD" },
  cash: { balances: { TWD: 100000, USD: 1000 }, asOf: date + "T05:00:00Z", confirmed: true },
  cashValueTwd: 132000, options: [], optionValueTwd: 0, benchmarks: {},
  knownHoldingsValueTwd: holdings.reduce((s, h) => s + (h.marketValue ?? 0) * (h.currency === "USD" ? 32 : 1), 0),
  holdingsComplete: true, complete: true, issues: [], ...extra,
});

export const H = (symbol, market, currency, broker, shares, cost, marketValue) =>
  ({ symbol, market, currency, broker, shares, cost, marketValue, pnl: marketValue === null ? null : marketValue - cost, priceAt: "2026-12-10T05:00:00Z" });

export const latest = snapshot("2026-12-10", [
  H("2330", "TW", "TWD", "sinopac", 1000, 500000, 1000000),
  H("0050", "TW", "TWD", "sinopac", 2000, 300000, 400000),
  H("AAPL", "US", "USD", "schwab", 50, 8000, 12500),
  H("AAPL", "US", "USD", "manual", 10, 2000, 2500),
]);
export const weekAgo = snapshot("2026-12-03", [
  H("2330", "TW", "TWD", "sinopac", 800, 400000, 780000),
  H("0050", "TW", "TWD", "sinopac", 2000, 300000, 390000),
  H("2603", "TW", "TWD", "sinopac", 1000, 150000, 160000),
]);

// 假的 Firebase + Firestore REST，記錄每個請求，順便確認連接器沒發出任何寫入。
export function fakeGoogle({ snapshots = [latest, weekAgo], uid = UID, targets = null, importRuns = [
  { source: "schwab-json", status: "completed", startedAt: "2026-11-20T01:00:00Z", endedAt: "2026-11-20T01:01:00Z" },
  { source: "schwab-json", status: "interrupted", startedAt: "2026-12-09T01:00:00Z" },
] } = {}) {
  const calls = [];
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const docName = (path) => `projects/p/databases/(default)/documents/${path}`;
  const fetchImpl = async (url, init = {}) => {
    url = String(url);
    calls.push({ url, method: init.method || "GET", body: init.body ? String(init.body) : null });
    if (url.startsWith("https://securetoken.googleapis.com/")) return json({ id_token: "id-token", user_id: uid, refresh_token: "r" });
    if (url.endsWith(":runQuery")) {
      const q = JSON.parse(init.body).structuredQuery;
      if (q.orderBy?.some((o) => o.direction === "DESCENDING")) return json([{ error: { message: "The query requires an index." } }], 400);
      if (q.from[0].collectionId === "importRuns") {
        const want = q.where.fieldFilter.value.stringValue;
        return json(importRuns.filter((r) => r.source === want)
          .map((r, i) => ({ document: { name: docName(`users/${uid}/importRuns/run${i}`), fields: encFields(r) } })));
      }
      const bound = (op) => q.where && [q.where, ...(q.where.compositeFilter?.filters || [])]
        .find((f) => f.fieldFilter?.op === op)?.fieldFilter.value.referenceValue.split("/").pop();
      const from = bound("GREATER_THAN_OR_EQUAL"), to = bound("LESS_THAN_OR_EQUAL");
      const rows = snapshots.filter((s) => (!from || s.date >= from) && (!to || s.date <= to))
        .sort((a, b) => (a.date < b.date ? -1 : 1)).slice(0, q.limit ?? Infinity);
      return json(rows.map((s) => ({ document: { name: docName(`users/${uid}/assetSnapshots/${s.date}`), fields: encFields(s) } })));
    }
    if (url.endsWith(":batchGet")) {
      const names = { "TW:2330": "台積電", "TW:0050": "元大台灣50" };
      return json(JSON.parse(init.body).documents.map((d) => {
        const key = d.split("/").pop();
        return names[key] && !d.includes("/users/") ? { found: { name: d, fields: encFields({ name: names[key], ...(key === "TW:2330" ? { sector: "半導體" } : {}) }) } } : { missing: d };
      }));
    }
    const m = url.match(/\/users\/[^/]+\/(\w+)\/([^/?]+)$/);
    if (m && m[1] === "assetSnapshots") {
      const s = snapshots.find((x) => x.date === decodeURIComponent(m[2]));
      return s ? json({ name: docName(`users/${uid}/assetSnapshots/${s.date}`), fields: encFields(s) }) : json({}, 404);
    }
    if (m && m[1] === "settings" && m[2] === "targets" && targets) return json({ name: docName("x/targets"), fields: encFields(targets) });
    if (m && m[1] === "syncMeta" && m[2] === "sinopac") return json({ name: docName("x/sinopac"), fields: encFields({ lastSyncAt: "2026-12-10T05:40:00Z", lastSuccess: true }) });
    return json({ error: { message: "not found" } }, 404);
  };
  return { fetchImpl, calls };
}
