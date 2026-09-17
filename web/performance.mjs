const DAY = 86400000;
const finite = v => typeof v === "number" && Number.isFinite(v);
function day(value) {
  const n = Date.parse(value + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "") || !Number.isFinite(n) || new Date(n).toISOString().slice(0, 10) !== value) throw Error("日期無效。");
  return n / DAY;
}
// Date-only flows use the end-of-day Modified Dietz convention, not exact TWR.
export function performanceReport(snapshots, cashflows, { start, end, confirmed = false, benchmark = "SPY" }) {
  if (!confirmed) throw Error("請先確認所選期間的外部入出金已完整登錄（含沒有入出金的期間）。");
  if (day(start) >= day(end)) throw Error("起日必須早於迄日。");
  const rows = snapshots.filter(s => s.date >= start && s.date <= end).slice().sort((a, b) => a.date.localeCompare(b.date));
  if (rows.length < 2 || rows[0].date !== start || rows.at(-1).date !== end) throw Error("起訖日都必須有資產快照，且至少兩筆。");
  if (new Set(rows.map(s => s.date)).size !== rows.length) throw Error("同日快照重複，請先核對。");
  if (rows.some(s => !s.complete || !finite(s.totalAssetsTwd) || s.totalAssetsTwd <= 0)) throw Error("區間內有不完整或非正總資產，暫不能計算報酬率。");
  for (const f of cashflows) if (f.status !== "void") day(f.date);
  const flows = cashflows.filter(f => f.status !== "void" && f.date > start && f.date <= end).map(f => {
    day(f.date);
    if (f.status !== "active" || !finite(f.amount) || f.amount <= 0 || !["deposit", "withdrawal"].includes(f.direction) || !["TWD", "USD"].includes(f.currency)) throw Error("區間內入出金資料無效。");
    if (f.currency === "USD" && (!finite(f.fxRate) || f.fxRate <= 0)) throw Error(f.date + " 美元入出金缺少當日匯率；請作廢後重新登錄。");
    return { date: f.date, amount: f.amount * (f.currency === "USD" ? f.fxRate : 1) * (f.direction === "deposit" ? 1 : -1) };
  });
  let index = 1, peak = 1, maxDrawdown = 0;
  const points = [{ date: start, index: 100, return: 0, drawdown: 0 }];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i], duration = day(b.date) - day(a.date);
    const between = flows.filter(f => f.date > a.date && f.date <= b.date);
    const net = between.reduce((s, f) => s + f.amount, 0);
    const denominator = a.totalAssetsTwd + between.reduce((s, f) => s + f.amount * (day(b.date) - day(f.date)) / duration, 0);
    if (!(denominator > 0)) throw Error("加權投入資本非正，無法可靠計算報酬率。");
    const r = (b.totalAssetsTwd - a.totalAssetsTwd - net) / denominator;
    if (!finite(r) || r <= -1) throw Error("區間報酬異常，請核對入出金與估值。");
    index *= 1 + r;
    if (!finite(index)) throw Error("累積報酬超出計算範圍。");
    peak = Math.max(peak, index);
    const drawdown = index / peak - 1;
    maxDrawdown = Math.min(maxDrawdown, drawdown);
    points.push({ date: b.date, index: index * 100, return: index - 1, drawdown });
  }
  const bases = rows.map(s => s.benchmarks?.[benchmark]?.valueTwd);
  const benchmarkPoints = bases.every(v => finite(v) && v > 0)
    ? rows.map((s, i) => ({ date: s.date, index: bases[i] / bases[0] * 100 })) : [];
  const netFlows = flows.reduce((s, f) => s + f.amount, 0);
  return { points, totalReturn: index - 1, maxDrawdown, netFlows,
    profit: rows.at(-1).totalAssetsTwd - rows[0].totalAssetsTwd - netFlows,
    benchmarkPoints, benchmarkReturn: benchmarkPoints.length ? benchmarkPoints.at(-1).index / 100 - 1 : null,
    intervals: rows.length - 1, start, end };
}
