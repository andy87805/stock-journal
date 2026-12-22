// 嘉信沒有 API，只能手動匯出 JSON 再匯入；隔太久沒匯入，美股持股、配息與現金都會落後。
// App 總覽與 MCP 連接器共用同一套判斷。
export const SCHWAB_IMPORT_STALE_DAYS = 14;
const DAY_MS = 86400000;

const time = (v) => {
  const d = v instanceof Date ? v : new Date(v ?? "");
  return Number.isFinite(+d) ? +d : null;
};

// runs：importRuns（source、status、startedAt、endedAt）；trades：可選，舊版匯入沒有 importRuns 時用 syncedAt 補。
// 最近一次沒有完成的嘉信匯入（比最後一次成功還新才算），給連接器回報「為什麼沒匯進去」。
export function latestImportProblem(runs = []) {
  const done = runs.filter((r) => r.source === "schwab-json" && r.status === "completed")
    .map((r) => String(r.endedAt ?? r.startedAt ?? "")).sort().at(-1) || "";
  const failed = runs.filter((r) => r.source === "schwab-json" && !["completed", "undone"].includes(r.status) &&
    String(r.startedAt ?? "") > done).sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt))).at(-1);
  if (!failed) return null;
  return { status: failed.status, startedAt: failed.startedAt ?? null, error: failed.error ?? null,
    wroteNothing: failed.status === "interrupted" && !failed.audit };
}

// 會讓每日快照停擺的匯入紀錄；規則和 sync/snapshot_sync.py 的 blocking_imports 相同。
export function blockingImports(runs = []) {
  const done = runs.filter((r) => r.status === "completed");
  return runs.filter((r) => {
    if (["undoing", "undo_partial"].includes(r.status)) return true;
    if (!["running", "interrupted"].includes(r.status) || (r.status === "interrupted" && !r.audit)) return false;
    return !done.some((d) => d.source === r.source && String(d.startedAt ?? "") > String(r.startedAt ?? "") &&
      (d.sourceRows || 0) >= (r.sourceRows || 0));
  });
}

export function schwabImportFreshness({ runs = [], trades = [] } = {}, now = new Date()) {
  const times = [
    ...runs.filter((r) => r.source === "schwab-json" && r.status === "completed").map((r) => time(r.endedAt ?? r.startedAt)),
    ...trades.filter((t) => t.broker === "schwab").map((t) => time(t.syncedAt)),
  ].filter((t) => t !== null);
  if (!times.length) return { lastImportAt: null, ageDays: null, stale: true };
  const last = Math.max(...times);
  const ageDays = Math.max(0, Math.floor((+now - last) / DAY_MS));
  return { lastImportAt: new Date(last).toISOString(), ageDays, stale: ageDays > SCHWAB_IMPORT_STALE_DAYS };
}
