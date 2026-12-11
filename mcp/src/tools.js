import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { firebaseConfig } from "../../web/firebase-config.js";
import { FirestoreReader, exchangeRefreshToken } from "./firebase.js";
import {
  compareSnapshots,
  exposureReport,
  historyRows,
  portfolioSummary,
  snapshotOnOrBefore,
  symbolKey,
} from "./portfolio.js";
import { symbolVariants } from "../../web/symbol-aliases.mjs";
import { schwabImportFreshness, latestImportProblem } from "../../web/import-freshness.mjs";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "格式為 YYYY-MM-DD");
const json = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (message) => ({ isError: true, content: [{ type: "text", text: message }] });
const shiftDate = (date, days) => new Date(Date.parse(date + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);

const NO_SNAPSHOT =
  "找不到資產快照。快照由 GitHub Actions 的 Sync Trading Data 工作每個交易日寫入 users/{uid}/assetSnapshots；請確認同步有在跑。";

// props 是授權完成時存進 grant 的內容（由 workers-oauth-provider 加密保存）：{ uid, firebaseRefreshToken }
export function buildServer({ props, origin, now = () => new Date(), fetchImpl = fetch }) {
  const server = new McpServer(
    { name: "stock-journal", version: "1.0.0" },
    {
      instructions:
        "唯讀存取使用者在 stock-journal App 的持股與曝險資料（每日資產快照）。" +
        "給配置調整建議前，先看 complete、issues 與 ageDays：資料不完整或過舊時要先講清楚限制，不要把缺值當零。",
    },
  );

  let readerPromise;
  const reader = () =>
    (readerPromise ??= exchangeRefreshToken(props.firebaseRefreshToken, firebaseConfig.apiKey, origin + "/", fetchImpl).then(
      ({ idToken, uid }) => {
        // refresh token 換出來的身分必須就是授權時那個人，不然寧可失敗。
        if (uid !== props.uid) throw new Error("Firebase 身分與授權不符，請重新連接");
        return new FirestoreReader({ projectId: firebaseConfig.projectId, idToken, uid, fetchImpl });
      },
    ));

  const loadSnapshot = async (date) => {
    const db = await reader();
    const [snap] = date ? [await db.getUserDoc("assetSnapshots", date)] : await db.latestUserDocs("assetSnapshots", 1);
    if (!snap) return { db, snap: null, names: {} };
    snap.date ??= snap.id;
    const keys = [...new Set((snap.holdings || []).flatMap((h) => symbolVariants(h.market, h.symbol).map((s) => symbolKey(h.market, s))))];
    return { db, snap, names: await db.symbolNames(keys) };
  };

  const guard = (fn) => async (args) => {
    try {
      return await fn(args);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  };

  server.registerTool(
    "get_holdings",
    {
      title: "取得目前持股",
      description:
        "回傳最新（或指定日期）資產快照中的每檔持股：股數、成本、市值、未實現損益、產業、占持股比重，以及現金、未平倉選擇權、匯率、" +
        "總資產與資料完整度（complete / issues）、各券商最後同步時間，以及距上次嘉信手動匯入天數（syncStatus.schwabImport，stale 為 true 表示美股資料可能落後）。同一檔在不同券商會合併成一筆。",
      inputSchema: { date: DATE.optional().describe("快照日期（台灣日期）；省略則取最新一份") },
      annotations: { ...READ_ONLY, title: "取得目前持股" },
    },
    guard(async ({ date }) => {
      const { db, snap, names } = await loadSnapshot(date);
      if (!snap) return fail(date ? `${date} 沒有資產快照` : NO_SNAPSHOT);
      const [syncStatus, runs] = await Promise.all([db.syncStatus(), db.importRuns("schwab-json").catch(() => null)]);
      const problem = runs ? latestImportProblem(runs) : null;
      const schwabImport = runs
        ? { ...schwabImportFreshness({ runs }, now()), ...(problem ? { lastProblem: problem } : {}) }
        : { lastImportAt: null, ageDays: null, stale: null, error: "讀不到匯入紀錄" };
      return json({ ...portfolioSummary(snap, names, now()), syncStatus: { ...syncStatus, schwabImport } });
    }),
  );

  server.registerTool(
    "get_exposure",
    {
      title: "取得曝險分析",
      description:
        "依個股、產業、幣別、市場、資產類別（個股/ETF）分組的曝險比重（新台幣計），集中度指標（前 1/3/5 大占比、HHI、有效持股數），" +
        "含現金與選擇權的整體配置、槓桿 ETF 換算回標的的名目曝險（leveragedExposure），以及使用者設定的配置目標與偏離（targets）。" +
        "用於評估配置是否過度集中、幣別與產業是否失衡；有 targets 時以它為建議基準。",
      inputSchema: { date: DATE.optional().describe("快照日期；省略則取最新一份") },
      annotations: { ...READ_ONLY, title: "取得曝險分析" },
    },
    guard(async ({ date }) => {
      const { db, snap, names } = await loadSnapshot(date);
      if (!snap) return fail(date ? `${date} 沒有資產快照` : NO_SNAPSHOT);
      const targets = await db.getUserDoc("settings", "targets").catch(() => null);
      return json(exposureReport(snap, names, now(), { targets }));
    }),
  );

  server.registerTool(
    "get_allocation_changes",
    {
      title: "比較配置變化",
      description:
        "比較最新快照與 N 天前（取不晚於該日的最近一份）快照：每檔的股數與比重變化（新建倉/加碼/減碼/出清），" +
        "並附上期間內每日總資產的時間序列。適合每週回顧「上週做了什麼、配置往哪裡移動」。",
      inputSchema: {
        days: z.number().int().min(1).max(366).default(7).describe("往回比較的天數，預設 7"),
        to: DATE.optional().describe("比較的終點日期；省略則為最新一份"),
      },
      annotations: { ...READ_ONLY, title: "比較配置變化" },
    },
    guard(async ({ days, to }) => {
      const db = await reader();
      const [latest] = to ? [await db.getUserDoc("assetSnapshots", to)] : await db.latestUserDocs("assetSnapshots", 1);
      if (!latest) return fail(to ? `${to} 沒有資產快照` : NO_SNAPSHOT);
      latest.date ??= latest.id;
      const target = shiftDate(latest.date, -days);
      // 多往前抓幾天，週末與假日沒有快照時才找得到「不晚於目標日」的那一份。
      const range = await db.latestUserDocs("assetSnapshots", days + 10, { from: shiftDate(target, -7), to: latest.date });
      for (const s of range) s.date ??= s.id;
      // 快照還沒累積滿 N 天時，退而用現有最早的一份，並在結果標明實際間隔。
      const earlier = range.filter((x) => x.date < latest.date).sort((a, b) => (a.date < b.date ? -1 : 1));
      let older = snapshotOnOrBefore(range, target) || earlier[0];
      // 範圍內都沒有（例如同步停了好幾週），再往前找最近的一份，而不是誤報沒有歷史。
      if (!older) {
        [older] = await db.latestUserDocs("assetSnapshots", 1, { to: shiftDate(latest.date, -1) });
        if (older) older.date ??= older.id;
      }
      if (!older) {
        return fail(`目前只有 ${latest.date} 一份資產快照，還沒有可比較的歷史。快照每個交易日自動累積，約一週後就能比較週變化。`);
      }
      const gapDays = Math.round((Date.parse(latest.date) - Date.parse(older.date)) / 86400000);
      const keys = [...new Set([...(older.holdings || []), ...(latest.holdings || [])].flatMap((h) => symbolVariants(h.market, h.symbol).map((s) => symbolKey(h.market, s))))];
      const names = await db.symbolNames(keys);
      return json({
        ...compareSnapshots(older, latest, names),
        requestedDays: days,
        actualGapDays: gapDays,
        ...(gapDays < days
          ? { warning: `快照只累積到 ${older.date}，實際只比較了 ${gapDays} 天，不是完整的 ${days} 天。` }
          : gapDays > days + 4
            ? { warning: `${target} 前後沒有快照，最近一份是 ${older.date}，實際比較了 ${gapDays} 天。中間可能是同步中斷，變化不能當成 ${days} 天內發生的。` }
            : {}),
        history: historyRows([older, ...range.filter((s) => s.date > older.date)]),
      });
    }),
  );

  return server;
}
